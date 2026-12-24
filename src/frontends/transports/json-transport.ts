// The SDK's Streamable HTTP transport in JSON-response mode, without its retention of answered requests.
import type { JSONRPCMessage, RequestId } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

/** The SDK's private bookkeeping, as of 1.32.x (the dependency is pinned; mcp-http.test.ts checks it). */
interface Internals {
  _webStandardTransport: {
    _requestToStreamMapping: Map<RequestId, string>;
    _streamMapping: Map<string, unknown>;
  };
}

/**
 * In JSON mode the SDK (up to 1.32.3) keeps the stream entry of an answered POST until the session
 * closes, and with it the whole response: every screenshot of a session stayed in memory. This drops
 * the entry once the SDK has handed over the POST's last response. No public call does it:
 * closeSSEStream() finds the entry by its request id, which the SDK has forgotten by then.
 * Remove this class once the pinned SDK has the fix (typescript-sdk issue 2559, pull request 2747).
 */
export class JsonResponseTransport extends StreamableHTTPServerTransport {
  constructor(options: Omit<NonNullable<ConstructorParameters<typeof StreamableHTTPServerTransport>[0]>, 'enableJsonResponse'>) {
    super({ ...options, enableJsonResponse: true });
  }

  override async send(message: JSONRPCMessage, options?: { relatedRequestId?: RequestId }): Promise<void> {
    const id = 'method' in message ? undefined : message.id;
    const { _requestToStreamMapping: requests, _streamMapping: streams } = (this as unknown as Internals)._webStandardTransport;
    const stream = id === undefined ? undefined : requests.get(id);
    await super.send(message, options);
    // A batch is answered as one: its ids stay known until the last response is in.
    if (id !== undefined && stream !== undefined && requests.get(id) !== stream) streams.delete(stream);
  }

  /** POSTs the SDK still keeps an entry for (tests). */
  retained(): number {
    return (this as unknown as Internals)._webStandardTransport._streamMapping.size;
  }
}
