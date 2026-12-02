/** gRPC status code names, by code. */
export const GRPC_CODES = ['OK', 'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND', 'ALREADY_EXISTS', 'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED', 'OUT_OF_RANGE', 'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS', 'UNAUTHENTICATED'] as const;

/**
 * The HTTP status a gRPC code corresponds to (the mapping gRPC's own HTTP gateway uses), so rejections and failures
 * are counted the same way for both: 4xx rejected by the server, 5xx failed.
 */
export function grpcHttpStatus(code: number): number {
  return [200, 499, 500, 400, 504, 404, 409, 403, 429, 400, 409, 400, 501, 500, 503, 500, 401][code] ?? 500;
}
