// Browser-safe names shared by the local board's server and its pages.
/** Header the board's own pages send; only that origin can read the token. */
export const LOCAL_OPERATOR_HEADER = "x-paperclip-local-operator";
/**
 * Old query parameter for the socket token. Sockets now carry the token in
 * `Sec-WebSocket-Protocol`; the name is kept only so logs and plugin
 * forwarding can strip it from addresses that older pages still send.
 */
export const LOCAL_OPERATOR_SOCKET_PARAM = "operator";
/** URL fragment the sign-in redirect uses to hand the token to the board page. */
export const LOCAL_OPERATOR_FRAGMENT_KEY = "paperclip-local-operator";

/**
 * A browser cannot set headers on a WebSocket, but it can offer subprotocols.
 * The board page offers this marker plus `paperclip.operator.<token>`. The
 * server reads the token from the second entry and only ever answers with the
 * marker, so the token never appears in a URL or in a response.
 */
export const LOCAL_OPERATOR_SOCKET_PROTOCOL = "paperclip.operator";
const TOKEN_PROTOCOL_PREFIX = `${LOCAL_OPERATOR_SOCKET_PROTOCOL}.`;

/** The subprotocols the board page adds to a socket that authenticates with the operator token. */
export function localOperatorSocketProtocols(token: string): string[] {
  return [LOCAL_OPERATOR_SOCKET_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`];
}

function protocolList(header: string | string[] | undefined): string[] {
  const values = Array.isArray(header) ? header : header ? [header] : [];
  return values.flatMap((value) => value.split(",")).map((entry) => entry.trim()).filter(Boolean);
}

export interface LocalOperatorSocketProtocols {
  /** The operator token the page offered, if any. */
  token: string | null;
  /** Whether the page offered the marker protocol, which the server may answer with. */
  offeredMarker: boolean;
  /** Every other subprotocol the page offered, in order, for the real socket protocol. */
  others: string[];
}

export function parseLocalOperatorSocketProtocols(header: string | string[] | undefined): LocalOperatorSocketProtocols {
  let token: string | null = null;
  let offeredMarker = false;
  const others: string[] = [];
  for (const entry of protocolList(header)) {
    if (entry === LOCAL_OPERATOR_SOCKET_PROTOCOL) offeredMarker = true;
    else if (entry.startsWith(TOKEN_PROTOCOL_PREFIX)) token ??= entry.slice(TOKEN_PROTOCOL_PREFIX.length) || null;
    else others.push(entry);
  }
  return { token, offeredMarker, others };
}

/** The subprotocol a server answers with: the page's own first protocol, else the operator marker, never the token. */
export function selectLocalOperatorSocketProtocol(protocols: Iterable<string>): string | false {
  const offered = parseLocalOperatorSocketProtocols([...protocols].join(","));
  if (offered.others.length) return offered.others[0]!;
  return offered.offeredMarker ? LOCAL_OPERATOR_SOCKET_PROTOCOL : false;
}
