/** A non-2xx response from the webmux server; `message` is the server's error text. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
