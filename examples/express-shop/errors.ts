export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export class NotFoundError extends HttpError { constructor(message: string) { super(404, message); } }
export class PaymentDeclinedError extends HttpError { constructor(message: string) { super(402, message); } }
