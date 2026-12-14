// A byte stream under the RFB engine (§8.1.1). The engine imports nothing from the rest of the project.

export interface ByteStream {
  /** Exactly n bytes, or a rejection when the stream ends first. */
  read(n: number, signal?: AbortSignal): Promise<Uint8Array>;
  /**
   * Resolves once the data has left this process's own buffers (handed to the socket). signal: the
   * caller stops waiting for that; data already queued may still go out, so the rejection is not an
   * abort (§4.2: such input counts as possibly sent).
   */
  write(data: Uint8Array, signal?: AbortSignal): Promise<void>;
  /**
   * graceful: flush pending writes and end the stream in an orderly way (deliberate disconnects);
   * otherwise tear it down at once.
   */
  close(opts?: { graceful?: boolean }): void;
  /** Settles when the stream has ended, with the reason. */
  readonly closed: Promise<{ error?: Error }>;
  /**
   * The TLS layer underneath, as its creator established it. 'verified': the peer certificate was
   * checked against a trust store or a pin. The handshake uses it to decide whether a security
   * type that sends a password in clear may be chosen at all (§8.1.2).
   */
  readonly outerTls: 'none' | 'unverified' | 'verified';
  /** For status and errors: "tcp win-desk.example.net:5900", "wss pve.example.net:8006". */
  readonly describe: string;
  /**
   * Total bytes received from the peer so far, consumed or not. The connection compares it with
   * the bytes it has consumed to tell whether an update arrived after a request was written (§8.1.5).
   */
  readonly bytesReceived: number;
}
