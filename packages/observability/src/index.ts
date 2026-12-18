import { randomUUID } from "node:crypto";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export const REDACTED_VALUE = "[REDACTED]";

const SENSITIVE_KEY_PATTERNS = [
  /access[_-]?token/i,
  /refresh[_-]?token/i,
  /webhook[_-]?secret/i,
  /signing[_-]?secret/i,
  /master[_-]?encryption[_-]?key/i,
  /authorization/i,
  /api[_-]?key/i,
  /password/i,
  /secret/i,
  /^token$/i,
  /^mac$/i,
];

export interface LogContext {
  correlation_id?: string;
  parent_correlation_id?: string;
  tenant_id?: string;
  service?: string;
  [key: string]: unknown;
}

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  service: string;
  message: string;
  correlation_id?: string;
  parent_correlation_id?: string;
  tenant_id?: string;
  meta?: Record<string, unknown>;
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

export function redactSensitiveData(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    // Also redact inline Bearer tokens or known API key / webhook secret prefixes
    if (/^Bearer\s+\S+/i.test(value)) {
      return `Bearer ${REDACTED_VALUE}`;
    }
    if (/^(cp_live_|cp_test_|whsec_)\S+/i.test(value)) {
      return REDACTED_VALUE;
    }
    return value;
  }

  if (typeof value !== "object") {
    return value;
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }

  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, seen));
  }

  const record = value as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (isSensitiveKey(k)) {
      sanitized[k] = REDACTED_VALUE;
    } else {
      sanitized[k] = redactSensitiveData(v, seen);
    }
  }
  return sanitized;
}

export function generateCorrelationId(prefix = "corr"): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

export interface LoggerOptions {
  service: string;
  level?: LogLevel;
  writer?: (line: string) => void;
  baseContext?: LogContext;
}

export class StructuredLogger {
  private readonly service: string;
  private readonly minWeight: number;
  private readonly writer: (line: string) => void;
  private readonly baseContext: LogContext;

  constructor(options: LoggerOptions) {
    this.service = options.service;
    const level = options.level ?? (process.env.LOG_LEVEL as LogLevel | undefined) ?? "info";
    this.minWeight = LOG_LEVEL_WEIGHT[level] ?? LOG_LEVEL_WEIGHT.info;
    this.writer = options.writer ?? ((line: string) => process.stdout.write(`${line}\n`));
    this.baseContext = options.baseContext ?? {};
  }

  child(context: LogContext): StructuredLogger {
    return new StructuredLogger({
      service: context.service ?? this.service,
      level: this.getLevelName(),
      writer: this.writer,
      baseContext: { ...this.baseContext, ...context },
    });
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.log("debug", message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.log("info", message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.log("warn", message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.log("error", message, meta);
  }

  private getLevelName(): LogLevel {
    for (const [name, weight] of Object.entries(LOG_LEVEL_WEIGHT)) {
      if (weight === this.minWeight) {
        return name as LogLevel;
      }
    }
    return "info";
  }

  private log(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (LOG_LEVEL_WEIGHT[level] < this.minWeight) {
      return;
    }

    const combinedMeta: Record<string, unknown> = {
      ...this.baseContext,
      ...meta,
    };

    const correlationId = combinedMeta.correlation_id as string | undefined;
    const parentCorrelationId = combinedMeta.parent_correlation_id as string | undefined;
    const tenantId = combinedMeta.tenant_id as string | undefined;

    delete combinedMeta.correlation_id;
    delete combinedMeta.parent_correlation_id;
    delete combinedMeta.tenant_id;
    delete combinedMeta.service;

    const sanitizedMeta =
      Object.keys(combinedMeta).length > 0
        ? (redactSensitiveData(combinedMeta) as Record<string, unknown>)
        : undefined;

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      service: this.service,
      message,
      ...(correlationId ? { correlation_id: correlationId } : {}),
      ...(parentCorrelationId ? { parent_correlation_id: parentCorrelationId } : {}),
      ...(tenantId ? { tenant_id: tenantId } : {}),
      ...(sanitizedMeta ? { meta: sanitizedMeta } : {}),
    };

    this.writer(JSON.stringify(entry));
  }
}

export function createLogger(options: LoggerOptions): StructuredLogger {
  return new StructuredLogger(options);
}

export interface ProcessMemorySnapshot {
  rss_mb: number;
  heap_used_mb: number;
  heap_total_mb: number;
  external_mb: number;
}

export function getProcessMemorySnapshot(): ProcessMemorySnapshot {
  const usage = process.memoryUsage();
  const toMb = (bytes: number): number => Number((bytes / (1024 * 1024)).toFixed(2));
  return {
    rss_mb: toMb(usage.rss),
    heap_used_mb: toMb(usage.heapUsed),
    heap_total_mb: toMb(usage.heapTotal),
    external_mb: toMb(usage.external),
  };
}
