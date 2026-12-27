export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function errorBody(code: string, message: string, details?: unknown) {
  const error: { code: string; message: string; details?: unknown } = { code, message };
  if (details !== undefined) error.details = details;
  // Top-level code/message are duplicated for clients that do not unwrap `error`.
  return { error, code, message };
}

export function errorResponse(err: ApiError): Response {
  const body = errorBody(err.code, err.message, err.details);
  return new Response(JSON.stringify(body), {
    status: err.status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
