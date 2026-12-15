export { execute } from "./execute.js";
export { testEnvironment } from "./test.js";

/** This adapter only calls a remote service; it starts no process on the server's host. */
export const startsNoHostProcess = true as const;
