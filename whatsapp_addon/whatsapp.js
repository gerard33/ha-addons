const EventEmitter = require("eventemitter2");

// Baileys 7 is an ES module, so it is loaded with import() once
let baileys;
const loadBaileys = async () => (baileys ??= await import("baileys"));

const JID_SUFFIXES = ["@s.whatsapp.net", "@g.us", "@broadcast", "@lid"];
const hasJidSuffix = (id) => JID_SUFFIXES.some((suffix) => id.endsWith(suffix));

const MessageType = {
  text: "conversation",
  location: "locationMessage",
  liveLocation: "liveLocationMessage",
  image: "imageMessage",
  video: "videoMessage",
  document: "documentMessage",
  contact: "contactMessage",
};

// WhatsApp answers 403 (forbidden) when the account is banned or restricted.
// One 403 can be a fluke, so it is retried; after this many in a row the
// client stops reconnecting instead of knocking on WhatsApp's door every
// minute, which does not help and only makes the account look worse.
const FORBIDDEN_LIMIT = 3;

class WhatsappClient extends EventEmitter {
  #conn;
  #msgStore = new Map();
  #path;
  #refreshInterval;
  #sendPresenceUpdateInterval;
  #timeout;
  #attempts;
  #offline;
  #refreshMs;
  #logLevel;
  // Details of the current WebSocket, to explain why it was closed
  #diag = {};

  #status = {
    attempt: 0,
    connected: false,
    disconnected: false,
    reconnecting: false,
    forbidden: 0,
  };

  #toMilliseconds = (hrs, min, sec) => (hrs * 60 * 60 + min * 60 + sec) * 1000;

  constructor({
    path,
    timeout = 1e3,
    attempts = Infinity,
    offline = true,
    refreshMs,
    logLevel = "warn",
  }) {
    super();
    this.#path = path;
    this.#timeout = timeout;
    this.#attempts = attempts;
    this.#offline = offline;
    this.#refreshMs = refreshMs || this.#toMilliseconds(6, 0, 0);
    this.#logLevel = logLevel;
    this.connect();
  }

  connect = async () => {
    if (this.#status.connected) return;

    const {
      default: makeWASocket,
      fetchLatestBaileysVersion,
      fetchLatestWaWebVersion,
      useMultiFileAuthState,
      isJidStatusBroadcast,
      isJidNewsletter,
    } = await loadBaileys();

    const version = await this.#waVersion(
      fetchLatestWaWebVersion,
      fetchLatestBaileysVersion
    );
    const { state, saveCreds } = await useMultiFileAuthState(this.#path);

    this.#conn = makeWASocket({
      version,
      auth: state,
      syncFullHistory: false,
      markOnlineOnConnect: !this.#offline,
      logger: require("pino")({ level: this.#logLevel }),
      generateHighQualityLinkPreview: true,
      browser: ["Ubuntu", "Chrome", "20.0.04"],
      defaultQueryTimeoutMs: undefined,
      getMessage: async (key) => this.#msgStore.get(key.id),
      // Status updates (stories) and channels are not used by the add-on.
      // Ignoring them also stops decrypt failures on statuses, which made
      // Baileys ask the phone to resend them ("sync successful" on the
      // phone) after every reconnect.
      shouldIgnoreJid: (jid) =>
        !!jid && (isJidStatusBroadcast(jid) || isJidNewsletter(jid)),
    });

    this.#conn.ev.on("creds.update", (state) => {
      if (state.me) {
        this.emit("pair", {
          phone: state.me.id.split(":")[0],
          name: state.me.name,
        });
      }

      saveCreds(state);
    });

    this.#conn.ev.on("connection.update", this.#onConnectionUpdate);
    this.#watchSocket(this.#conn.ws);
  };

  // Records what happens on the WebSocket, so a disconnect can be explained:
  // who closed it (WhatsApp or the network), how long it was open and when
  // WhatsApp last sent something
  #watchSocket = (ws) => {
    const diag = (this.#diag = { startedAt: Date.now() });

    ws.on("open", () => {
      diag.openedAt = Date.now();
      const tcp = ws.socket?._socket;
      if (tcp) {
        diag.remote = `${tcp.remoteAddress}:${tcp.remotePort}`;
        diag.localPort = tcp.localPort;
      }
    });
    ws.on("message", () => (diag.lastReceivedAt = Date.now()));
    ws.on("pong", () => (diag.lastReceivedAt = Date.now()));
    ws.on("CB:xmlstreamend", () => (diag.serverEndedStream = true));
    // WhatsApp refused the login (e.g. 401, 403, 405) with a failure node
    ws.on("CB:failure", () => (diag.loginRefused = true));
    ws.on("error", (err) => (diag.socketError = err?.code || err?.message));
    ws.on("close", (code, reason) => {
      diag.closedAt = Date.now();
      diag.closeCode = code;
      diag.closeReason = reason?.toString() || undefined;
    });
  };

  #disconnectDetails = (lastDisconnect) => {
    const d = this.#diag;
    const now = Date.now();
    const seconds = (from) => (from ? Math.round((now - from) / 100) / 10 : null);
    // RFC 6455: 1006 = closed without a close frame (connection dropped),
    // 1000/1001 = closed normally by the other side
    const closedBy = d.loginRefused
      ? "whatsapp (login refused)"
      : d.serverEndedStream
      ? "whatsapp (stream end)"
      : d.closeCode === 1006
        ? "network (no close frame)"
        : d.closeCode
          ? `whatsapp (close code ${d.closeCode})`
          : "add-on";
    return {
      reason: lastDisconnect?.error?.message ?? null,
      closed_by: closedBy,
      ws_close_code: d.closeCode ?? null,
      ws_close_reason: d.closeReason ?? null,
      socket_error: d.socketError ?? null,
      connected_seconds: seconds(d.openedAt),
      last_received_seconds: seconds(d.lastReceivedAt),
      remote: d.remote ?? null,
      local_port: d.localPort ?? null,
    };
  };

  get isConnected() {
    return this.#status.connected && !this.#status.disconnected;
  }

  // Resolves as soon as the client is connected (again). With fresh=true it
  // waits for the next reconnect, also when the client still looks connected
  // (after a failed send, the dropped connection is not always noticed yet).
  // Rejects after timeoutMs, on logout, or when the client has given up.
  waitUntilConnected = (timeoutMs, { fresh = false } = {}) => {
    if (!fresh && this.isConnected) return Promise.resolve();
    if (this.#status.disconnected || timeoutMs <= 0)
      return Promise.reject(new WhatsappDisconnectedError());

    return new Promise((resolve, reject) => {
      const finish = (callback) => {
        clearTimeout(timer);
        this.off("ready", onReady);
        this.off("logout", onGone);
        callback();
      };
      const onReady = () => finish(resolve);
      const onGone = () => finish(() => reject(new WhatsappDisconnectedError()));
      const timer = setTimeout(onGone, timeoutMs);
      this.on("ready", onReady);
      this.on("logout", onGone);
    });
  };

  disconnect = (reconnect) => {
    if (this.#status.disconnected) return;

    this.#status.connected = false;
    this.#status.disconnected = !reconnect;
    this.#status.reconnecting = !!reconnect;

    return this.#conn.end();
  };

  restart = () => {
    this.emit("restart");
    return this.disconnect(true);
  };

  // The WhatsApp Web version the client reports. WhatsApp refuses versions it
  // has retired (since 1 December 2026: 405 "Connection Failure" for the
  // version baked into older Baileys releases). Prefer the version WhatsApp
  // Web itself uses now, then the one from the Baileys repository, and
  // otherwise let Baileys use its built-in version.
  #waVersion = async (fetchLatestWaWebVersion, fetchLatestBaileysVersion) => {
    const sources = [
      ["WhatsApp Web", fetchLatestWaWebVersion],
      ["Baileys repository", fetchLatestBaileysVersion],
    ];
    for (const [source, fetchVersion] of sources) {
      try {
        const { version, isLatest } = await fetchVersion();
        if (isLatest && Array.isArray(version)) {
          this.emit("version", { version: version.join("."), source });
          return version;
        }
      } catch (err) {
        // try the next source
      }
    }
    this.emit("version", { version: null, source: "built-in" });
    return undefined;
  };

  #toId = (phone) => {
    phone = phone.toString();
    if (!phone) throw new Error("Invalid phone");

    return `${phone.replace("+", "")}${hasJidSuffix(phone) ? "" : "@s.whatsapp.net"}`;
  };

  #reconnect = () => {
    if (this.#status.attempt++ > this.#attempts || this.#status.disconnected) {
      this.#status.reconnecting = false;
      this.#status.disconnected = true;
      return;
    }

    // Back off when WhatsApp stays unreachable: 1s, 2s, 4s ... max 60s
    const delay = Math.min(this.#timeout * 2 ** (this.#status.attempt - 1), 60e3);
    setTimeout(this.connect, delay);
  };

  #onConnectionUpdate = (event) => {
    if (event.qr) this.#onQr(event.qr);
    if (event.connection === "open") this.#onConnected(event);
    else if (event.connection === "close") this.#onDisconnected(event);
  };

  #onQr = (qr) => {
    this.emit("qr", qr);
  };

  #onConnected = (event) => {
    this.#status.attempt = 0;
    this.#status.forbidden = 0;
    this.#status.connected = true;
    this.#status.disconnected = false;
    this.#status.reconnecting = false;

    this.#refreshInterval = setInterval(() => this.restart(), this.#refreshMs);
    if (this.#offline) this.setSendPresenceUpdateInterval("unavailable");

    this.#conn.ev.on("messages.upsert", async ({ messages }) => {
      const msg = messages[0];

      if (msg?.message && !msg.key?.fromMe) {
        delete msg.message.messageContextInfo;
        const messageType = Object.keys(msg.message)[0];
        this.emit("msg", { type: messageType, ...msg });
      }
    });

    this.#conn.ev.on("presence.update", (presence) => {
      this.emit("presence_update", presence);
    });

    this.emit("ready");
  };

  #onDisconnected = ({ lastDisconnect }) => {
    this.#status.connected = false;

    clearInterval(this.#refreshInterval);
    this.setSendPresenceUpdateInterval();

    const statusCode = lastDisconnect?.error?.output?.statusCode;

    if (statusCode === baileys?.DisconnectReason.loggedOut) {
      this.#status.reconnecting = false;
      this.#status.disconnected = true;

      this.emit("logout");
      return;
    }

    const details = this.#disconnectDetails(lastDisconnect);
    this.emit("disconnected", statusCode, details);

    this.#status.forbidden = statusCode === 403 ? this.#status.forbidden + 1 : 0;
    if (this.#status.forbidden >= FORBIDDEN_LIMIT) {
      this.#status.reconnecting = false;
      this.#status.disconnected = true;
      this.emit("forbidden", details);
      return;
    }

    this.#reconnect();
  };

  setSendPresenceUpdateInterval = (status, id) => {
    clearInterval(this.#sendPresenceUpdateInterval);

    if (status) {
      try {
        this.sendPresenceUpdate(status, id);
      } catch (err) {
        clearInterval(this.#sendPresenceUpdateInterval);
      }

      this.#sendPresenceUpdateInterval = setInterval(() => {
        try {
          this.sendPresenceUpdate(status, id);
        } catch (err) {
          clearInterval(this.#sendPresenceUpdateInterval);
        }
      }, 10000);
    }
  };

  sendMessage = async (phone, msg, options) => {
    phone = phone.toString();
    if (this.#status.disconnected || !this.#status.connected) {
      throw new WhatsappDisconnectedError();
    }

    const id = this.#toId(phone);

    // Full JIDs (also @lid, used by Baileys 7 in incoming messages) are sent
    // as is; plain phone numbers are checked first
    let exists = hasJidSuffix(phone);
    if (!exists) {
      const [result] = (await this.#conn.onWhatsApp(id)) || [];
      exists = !!result?.exists;
    }

    if (exists) {
      try {
        const result = await this.#conn.sendMessage(id, msg, options);
        if (result?.key?.id && result.message) {
          this.#msgStore.set(result.key.id, result.message);
          if (this.#msgStore.size > 500)
            this.#msgStore.delete(this.#msgStore.keys().next().value);
        }
        return result;
      } catch (err) {
        throw toWhatsappError(err);
      }
    }

    throw new WhatsappNumberNotFoundError(phone);
  };

  waitForMessage(from, callback) {
    this.once("msg", (msg) => {
      if (msg.key.remoteJid === this.#toId(from)) callback(msg);
    });
  }

  sendPresenceUpdate = async (type, id) => {
    if (this.#status.disconnected || !this.#status.connected) {
      throw new WhatsappDisconnectedError();
    }

    try {
      await this.#conn.sendPresenceUpdate(type, id);
    } catch (err) {
      throw toWhatsappError(err);
    }
  };

  presenceSubscribe = async (phone) => {
    if (this.#status.disconnected || !this.#status.connected) {
      throw new WhatsappDisconnectedError();
    }

    const id = this.#toId(phone);

    let exists = id.endsWith("@lid");
    if (!exists) {
      const [result] = (await this.#conn.onWhatsApp(id)) || [];
      exists = !!result?.exists;
    }

    if (exists) {
      try {
        await this.#conn.presenceSubscribe(id);
      } catch (err) {
        throw toWhatsappError(err);
      }
    } else {
      throw new WhatsappNumberNotFoundError(phone);
    }
  };

  updateProfileStatus = async (status) => {
    if (this.#status.disconnected || !this.#status.connected) {
      throw new WhatsappDisconnectedError();
    }

    try {
      await this.#conn.updateProfileStatus(status);
    } catch (err) {
      throw toWhatsappError(err);
    }
  };
}

// Baileys errors (Boom) carry a status code; other errors do not
const toWhatsappError = (err) => {
  const statusCode = err?.output?.payload?.statusCode;
  if (statusCode) return new WhatsappError(statusCode);

  const error = new Error(
    `Send message failed. ${err?.message || "Unknown error"}`
  );
  error.name = "WhatsappError";
  return error;
};

class WhatsappNumberNotFoundError extends Error {
  constructor(phone = "", ...args) {
    super(phone, ...args);
    this.name = "WhatsappNumberNotFoundError";
    this.message = `Send message failed. Number ${phone} is not on Whatsapp.`;
    this.code = 404;
  }
}

class WhatsappDisconnectedError extends Error {
  constructor(message = "", ...args) {
    super(message, ...args);
    this.name = "WhatsappDisconnectedError";
    this.code = 401;
    this.message = `Send message failed. Whatsapp disconnected error.`;
  }
}

class WhatsappError extends Error {
  #errors = {
    428: "Connection Closed",
    440: "Connection Replaced",
    408: "Timed Out",
    401: "Logged Out",
    500: "Bad Session",
    515: "Restart Required",
    411: "Multidevice Mismatch",
  };

  constructor(message = "", ...args) {
    super(message, ...args);
    this.name = "WhatsappError";
    this.code = Number(this.message);
    this.message = `Send message failed. Whatsapp error ${this.message}: ${
      this.#errors[this.code] ?? "Unknown"
    }`;
  }
}

// Errors that mean the connection dropped, not that the request was wrong:
// worth one retry after the client has reconnected
const CONNECTION_ERROR_CODES = [408, 428, 503, 515];
const isConnectionError = (err) =>
  err?.name === "WhatsappDisconnectedError" ||
  (err?.name === "WhatsappError" && CONNECTION_ERROR_CODES.includes(err.code));

module.exports = { WhatsappClient, MessageType, isConnectionError, FORBIDDEN_LIMIT };
