"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  checkMailPermissions,
  parseMailFlags,
  resolveMailIdentity,
} = require("@lens-cli/mail");
const { mailRequest } = require("@lens-cli/mail");

const MAIL_ROOM_COMMANDS = new Set([
  "mail.room.open",
  "mail.room.list",
  "mail.room.invite",
  "mail.room.join",
  "mail.room.write",
  "mail.room.read",
  "mail.room.members",
  "mail.room.leave",
  "mail.room.remove",
  "mail.room.login",
  "mail.room.verify",
]);

class MailRoomExit extends Error {
  constructor(code, message) {
    super(message || `Mail room command exited with code ${code}`);
    this.name = "MailRoomExit";
    this.code = code;
  }
}

function isMailRoomCommand(command) {
  return MAIL_ROOM_COMMANDS.has(command);
}

function buildDependencies(overrides = {}) {
  return {
    parseMailFlags: overrides.parseMailFlags || parseMailFlags,
    resolveMailIdentity: overrides.resolveMailIdentity || resolveMailIdentity,
    checkMailPermissions: overrides.checkMailPermissions || checkMailPermissions,
    mailRequest: overrides.mailRequest || mailRequest,
    consoleRef: overrides.consoleRef || console,
    processRef: overrides.processRef || process,
    dateNow: overrides.dateNow || Date.now,
    fsRef: overrides.fsRef || fs,
    osRef: overrides.osRef || os,
    pathRef: overrides.pathRef || path,
  };
}

function roomSessionPath(deps) {
  return deps.pathRef.join(deps.osRef.homedir(), ".lens", "room.json");
}

function loadRoomSession(deps) {
  try {
    const session = JSON.parse(deps.fsRef.readFileSync(roomSessionPath(deps), "utf8"));
    return session && session.apiKey ? session : null;
  } catch {
    return null;
  }
}

function saveRoomSession(deps, address, apiKey) {
  const dir = deps.pathRef.join(deps.osRef.homedir(), ".lens");
  deps.fsRef.mkdirSync(dir, { recursive: true, mode: 0o700 });
  deps.fsRef.writeFileSync(
    roomSessionPath(deps),
    JSON.stringify({ address, apiKey }, null, 2),
    { mode: 0o600 },
  );
}

const hintState = new WeakMap();

function emitHint(deps, message) {
  if (!message) return;
  hintState.set(deps.processRef, true);
  deps.processRef.stderr.write(`${message}\n`);
}

function emitMissingHint(deps, code) {
  if (hintState.get(deps.processRef)) return;
  if (code === 2) {
    emitHint(deps, "Next: lens-room login <email>, then lens-room verify <email> <code> (or lens-mail setup --name <name>)");
  } else if (code === 4) {
    emitHint(deps, "Wait for the retry window, then rerun the same command.");
  } else if (code === 5) {
    emitHint(deps, "Check the Usage line above and retry. Run: lens-room --help (all commands)");
  } else if (code === 1) {
    emitHint(deps, "Next: lens-room list (see rooms you can access)");
  } else {
    emitHint(deps, "Check the room identity and retry: lens-room list. Run: lens-room --help for commands");
  }
}

function resultPayload(response) {
  return (response && response.data && response.data.data) || (response && response.data) || {};
}

function requireIdentity(flags, deps) {
  deps.checkMailPermissions();
  if (!flags.as) {
    const session = loadRoomSession(deps);
    if (session) return session;
  }
  const identity = deps.resolveMailIdentity(flags);
  if (identity) return identity;
  if (flags.as) {
    deps.consoleRef.error(`No mail identity found for --as ${flags.as}.`);
    deps.consoleRef.error(`Set it up with: lens-mail setup --name ${flags.as}`);
    throw new MailRoomExit(2);
  }
  deps.consoleRef.error("No mail or room identity configured.");
  deps.consoleRef.error("Email login: lens-room login <email>");
  deps.consoleRef.error("Then verify: lens-room verify <email> <code>");
  deps.consoleRef.error("After verify, Room commands use ~/.lens/room.json automatically.");
  deps.consoleRef.error("Or use lens mail: lens-mail setup --name <name>");
  throw new MailRoomExit(2);
}

function relativeTime(isoDate, deps) {
  const now = deps.dateNow();
  const then = new Date(isoDate).getTime();
  const diff = Math.floor((now - then) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function handleMailError(response, context, deps) {
  const { status } = response;
  const data = response.data || {};
  const message = data.error || "Unknown error";
  if (status === 401) {
    deps.consoleRef.error(`Auth error: ${message}`);
    deps.consoleRef.error("If your saved room session expired or was replaced, verify again: lens-room login <email>, then lens-room verify <email> <code>.");
    emitHint(deps, "Next: lens-room login <email>, then lens-room verify <email> <code>");
    throw new MailRoomExit(2);
  }
  if (status === 403) {
    deps.consoleRef.error(`Permission denied: ${message}`);
    emitHint(deps, "Check who you are with lens-room members <room>, or see rooms: lens-room list");
    throw new MailRoomExit(2);
  }
  if (status === 404) {
    deps.consoleRef.error(`Not found: ${data.error || context || "Resource not found"}`);
    deps.consoleRef.error("See rooms you can access: lens-room list");
    emitHint(deps, "Next: lens-room list (see rooms you can access)");
    throw new MailRoomExit(1);
  }
  if (status === 429) {
    const retryAfter = data.retryAfter || "unknown";
    deps.consoleRef.error(`Rate limited. Retry in ${retryAfter}s`);
    emitHint(deps, "Wait for the retry window, then rerun the same command.");
    throw new MailRoomExit(4);
  }
  if (status === 400 || status === 422) {
    deps.consoleRef.error(`Validation error: ${data.error || "Bad request"}`);
    if (/transfer_to/i.test(message)) {
      deps.consoleRef.error("Choose the new owner with: --transfer-to <active-member-address>");
      emitHint(deps, "Next: lens-room members <room> (pick an active member, then retry with --transfer-to <address>)");
    } else {
      emitHint(deps, "Check the command arguments and retry. Run: lens-room --help (all commands)");
    }
    throw new MailRoomExit(5);
  }
  deps.consoleRef.error(`Error: HTTP ${status} — ${data.error || "Unknown error"}`);
  emitHint(deps, "Next: lens-room list (or retry); run lens-room --help for commands");
  throw new MailRoomExit(3);
}

async function runOpen(args, deps) {
  const { flags, positional } = deps.parseMailFlags(args);
  const identity = requireIdentity(flags, deps);
  const name = positional[0];
  if (!name) {
    deps.consoleRef.error('Usage: lens-room open <name> [--desc "description"]');
    throw new MailRoomExit(5);
  }

  const payload = { name };
  if (flags.desc) payload.description = flags.desc;

  try {
    const response = await deps.mailRequest("POST", "/api/v1/mail/rooms", payload, identity.apiKey);
    if (response.status === 200 || response.status === 201) {
      if (flags.pretty) {
        deps.processRef.stderr.write(`Room "${name}" created\n`);
      } else {
        deps.consoleRef.log(JSON.stringify(response.data, null, 2));
      }
      emitHint(deps, `Next: lens-room invite ${name} <address> (members join with: lens-room join ${name})`);
      return;
    }
    handleMailError(response, `room ${name}`, deps);
  } catch (err) {
    if (err instanceof MailRoomExit) throw err;
    deps.consoleRef.error(`Network error: ${err.message}`);
    throw new MailRoomExit(3);
  }
}

async function runList(args, deps) {
  const { flags } = deps.parseMailFlags(args);
  const identity = requireIdentity(flags, deps);

  try {
    const response = await deps.mailRequest("GET", "/api/v1/mail/rooms", null, identity.apiKey);
    if (response.status !== 200) return handleMailError(response, "rooms", deps);

    const result = response.data;
    const rooms = (result && result.data && result.data.rooms) || (result && result.rooms) || [];
    if (flags.pretty) {
      deps.processRef.stderr.write(`Rooms: ${rooms.length}\n\n`);
      if (rooms.length === 0) {
        deps.processRef.stderr.write("  (no rooms)\n");
      } else {
        const hdr = `  ${"ROOM".padEnd(25)}${"UNREAD".padEnd(10)}${"ROLE".padEnd(10)}DESCRIPTION`;
        deps.processRef.stderr.write(`${hdr}\n`);
        deps.processRef.stderr.write(`  ${"-".repeat(hdr.trim().length)}\n`);
        for (const room of rooms) {
          const name = (room.name || "").slice(0, 23).padEnd(25);
          const unread = String(room.unread || 0).padEnd(10);
          const role = String(room.role || "").padEnd(10);
          const desc = (room.description || "").slice(0, 40);
          deps.processRef.stderr.write(`  ${name}${unread}${role}${desc}\n`);
        }
      }
    } else {
      deps.consoleRef.log(JSON.stringify(result, null, 2));
    }
    if (rooms.length === 0) {
      emitHint(deps, "No rooms yet. Create one: lens-room open <name> — or join one: lens-room join <room>");
    } else {
      const firstRoom = rooms[0].name || "<room>";
      emitHint(deps, `Next: lens-room read ${firstRoom} --last 20 (or write: lens-room write ${firstRoom} "<message>")`);
    }
  } catch (err) {
    if (err instanceof MailRoomExit) throw err;
    deps.consoleRef.error(`Network error: ${err.message}`);
    throw new MailRoomExit(3);
  }
}

async function runInvite(args, deps) {
  const { flags, positional } = deps.parseMailFlags(args);
  const identity = requireIdentity(flags, deps);
  const room = positional[0];
  const address = positional[1];
  if (!room || !address) {
    deps.consoleRef.error("Usage: lens-room invite <room> <address>");
    throw new MailRoomExit(5);
  }

  try {
    const response = await deps.mailRequest("POST", `/api/v1/mail/rooms/${encodeURIComponent(room)}/invite`, { address }, identity.apiKey);
    if (response.status === 200 || response.status === 201) {
      const result = resultPayload(response);
      const emailSent = result.email_sent === true;
      const emailError = typeof result.email_error === "string" ? result.email_error : "";
      if (flags.pretty) {
        if (emailSent) {
          deps.processRef.stderr.write(`Invited ${address} to room "${room}" and sent join instructions\n`);
        } else {
          deps.processRef.stderr.write(`Invited ${address} to room "${room}" (join email not sent${emailError ? `: ${emailError}` : ""})\n`);
        }
      } else {
        deps.consoleRef.log(JSON.stringify(response.data, null, 2));
      }
      if (emailSent) {
        emitHint(deps, `Invitation is pending. ${address} must join with: lens-room join ${room}`);
      } else {
        emitHint(deps, `Join email was not sent${emailError ? ` (${emailError})` : ""}. Share the room name and ask ${address} to join: lens-room join ${room}`);
      }
      if (!emailSent || !address.endsWith("@lenscli.com")) {
        emitHint(deps, `If ${address} doesn't use lens mail, verify first: lens-room login ${address}, then lens-room verify ${address} <code>`);
      }
      return;
    }
    handleMailError(response, `invite to ${room}`, deps);
  } catch (err) {
    if (err instanceof MailRoomExit) throw err;
    deps.consoleRef.error(`Network error: ${err.message}`);
    throw new MailRoomExit(3);
  }
}

async function runJoin(args, deps) {
  const { flags, positional } = deps.parseMailFlags(args);
  const identity = requireIdentity(flags, deps);
  const room = positional[0];
  if (!room) {
    deps.consoleRef.error("Usage: lens-room join <room>");
    throw new MailRoomExit(5);
  }

  try {
    const response = await deps.mailRequest("POST", `/api/v1/mail/rooms/${encodeURIComponent(room)}/join`, {}, identity.apiKey);
    if (response.status === 200 || response.status === 201) {
      if (flags.pretty) {
        deps.processRef.stderr.write(`Joined room "${room}"\n`);
      } else {
        deps.consoleRef.log(JSON.stringify(response.data, null, 2));
      }
      emitHint(deps, `Next: lens-room read ${room} --last 20 (or post: lens-room write ${room} "<message>")`);
      return;
    }
    handleMailError(response, `join ${room}`, deps);
  } catch (err) {
    if (err instanceof MailRoomExit) throw err;
    deps.consoleRef.error(`Network error: ${err.message}`);
    throw new MailRoomExit(3);
  }
}

async function runWrite(args, deps) {
  const { flags, positional } = deps.parseMailFlags(args);
  const identity = requireIdentity(flags, deps);
  const room = positional[0];
  const content = positional[1];
  if (!room || !content) {
    deps.consoleRef.error('Usage: lens-room write <room> "<content>" [--type <type>]');
    throw new MailRoomExit(5);
  }

  const payload = { content };
  if (flags.type) payload.type = flags.type;

  try {
    const response = await deps.mailRequest("POST", `/api/v1/mail/rooms/${encodeURIComponent(room)}/messages`, payload, identity.apiKey);
    if (response.status === 200 || response.status === 201) {
      const result = resultPayload(response);
      if (flags.pretty) {
        if (result.security_warning) deps.processRef.stderr.write(`Warning: ${result.security_warning}\n`);
        deps.processRef.stderr.write(`Message sent to "${room}"\n`);
      } else {
        deps.consoleRef.log(JSON.stringify(response.data, null, 2));
      }
      emitHint(deps, `Next: lens-room read ${room} (or see who's here: lens-room members ${room})`);
      return;
    }
    handleMailError(response, `write to ${room}`, deps);
  } catch (err) {
    if (err instanceof MailRoomExit) throw err;
    deps.consoleRef.error(`Network error: ${err.message}`);
    throw new MailRoomExit(3);
  }
}

async function runRead(args, deps) {
  const { flags, positional } = deps.parseMailFlags(args);
  const identity = requireIdentity(flags, deps);
  const room = positional[0];
  if (!room) {
    deps.consoleRef.error("Usage: lens-room read <room> [--after <seq>] [--limit <n>]");
    throw new MailRoomExit(5);
  }

  const params = new URLSearchParams();
  if (flags.after) params.set("after_seq", flags.after);
  const limit = flags.limit || flags.last;
  if (limit) params.set("limit", limit);
  const queryStr = params.toString();
  const apiPath = `/api/v1/mail/rooms/${encodeURIComponent(room)}/messages${queryStr ? `?${queryStr}` : ""}`;

  try {
    const response = await deps.mailRequest("GET", apiPath, null, identity.apiKey);
    if (response.status !== 200) return handleMailError(response, `room ${room}`, deps);

    const result = response.data;
    const messages = (result.data && result.data.messages) || result.messages || [];
    if (flags.pretty) {
      deps.processRef.stderr.write(`Room "${room}" — ${messages.length} messages\n\n`);
      if (messages.length === 0) {
        deps.processRef.stderr.write("  (no messages)\n");
      } else {
        const hdr = `  ${"SEQ".padEnd(8)}${"FROM".padEnd(25)}${"TYPE".padEnd(10)}${"TIME".padEnd(12)}CONTENT`;
        deps.processRef.stderr.write(`${hdr}\n`);
        deps.processRef.stderr.write(`  ${"-".repeat(hdr.trim().length)}\n`);
        for (const msg of messages) {
          const seq = String(msg.seq || "").padEnd(8);
          const from = (msg.sender_address || msg.from || "unknown").slice(0, 23).padEnd(25);
          const type = (msg.message_type || msg.type || "text").padEnd(10);
          const time = (msg.created_at ? relativeTime(msg.created_at, deps) : "").padEnd(12);
          const content = (msg.content || "").slice(0, 60);
          deps.processRef.stderr.write(`  ${seq}${from}${type}${time}${content}\n`);
          if (msg.security_warning) deps.processRef.stderr.write(`    ! ${msg.security_warning}\n`);
        }
      }
    } else {
      deps.consoleRef.log(JSON.stringify(result, null, 2));
    }
    if (messages.length === 0) {
      emitHint(deps, `No messages yet. Post the first one: lens-room write ${room} "<message>"`);
    } else {
      emitHint(deps, `Next: lens-room write ${room} "<message>" (or read new messages with: lens-room read ${room} --after <seq>)`);
    }
  } catch (err) {
    if (err instanceof MailRoomExit) throw err;
    deps.consoleRef.error(`Network error: ${err.message}`);
    throw new MailRoomExit(3);
  }
}

async function runMembers(args, deps) {
  const { flags, positional } = deps.parseMailFlags(args);
  const identity = requireIdentity(flags, deps);
  const room = positional[0];
  if (!room) {
    deps.consoleRef.error("Usage: lens-room members <room>");
    throw new MailRoomExit(5);
  }

  try {
    const response = await deps.mailRequest("GET", `/api/v1/mail/rooms/${encodeURIComponent(room)}/members`, null, identity.apiKey);
    if (response.status !== 200) return handleMailError(response, `room ${room}`, deps);

    const result = response.data;
    const members = (result.data && result.data.members) || result.members || [];
    if (flags.pretty) {
      deps.processRef.stderr.write(`Room "${room}" — ${members.length} members\n\n`);
      if (members.length === 0) {
        deps.processRef.stderr.write("  (no members)\n");
      } else {
        const hdr = `  ${"ADDRESS".padEnd(35)}${"ROLE".padEnd(12)}${"STATUS".padEnd(10)}JOINED`;
        deps.processRef.stderr.write(`${hdr}\n`);
        deps.processRef.stderr.write(`  ${"-".repeat(hdr.trim().length)}\n`);
        for (const member of members) {
          const addr = (member.address || member.agent || "unknown").slice(0, 33).padEnd(35);
          const role = (member.role || "member").padEnd(12);
          const status = (member.status || "active").padEnd(10);
          const joined = member.joined_at ? relativeTime(member.joined_at, deps) : "";
          deps.processRef.stderr.write(`  ${addr}${role}${status}${joined}\n`);
        }
      }
    } else {
      deps.consoleRef.log(JSON.stringify(result, null, 2));
    }
    if (members.length === 0) {
      emitHint(deps, `No members yet. Invite someone: lens-room invite ${room} <address>`);
    } else if (members.some((member) => member.status === "invited")) {
      emitHint(deps, `Pending invitees must join before posting: lens-room join ${room}`);
    } else {
      emitHint(deps, `Next: lens-room invite ${room} <address> (or write: lens-room write ${room} "<message>")`);
    }
  } catch (err) {
    if (err instanceof MailRoomExit) throw err;
    deps.consoleRef.error(`Network error: ${err.message}`);
    throw new MailRoomExit(3);
  }
}

async function runLogin(args, deps) {
  const { flags, positional } = deps.parseMailFlags(args);
  const email = positional[0];
  if (!email) {
    deps.consoleRef.error("Usage: lens-room login <email>");
    throw new MailRoomExit(5);
  }

  try {
    const response = await deps.mailRequest("POST", "/api/v1/mail/rooms/auth/request", { email }, null);
    if (response.status === 200 || response.status === 201) {
      const next = `lens-room verify ${email} <code>`;
      if (flags.pretty) {
        deps.processRef.stderr.write(`Verification code sent to ${email}. Run: ${next}\n`);
      } else {
        deps.consoleRef.log(JSON.stringify({ ok: true, sent: true, address: email, next }, null, 2));
      }
      emitHint(deps, `Next: ${next}`);
      return;
    }
    handleMailError(response, "room login", deps);
  } catch (err) {
    if (err instanceof MailRoomExit) throw err;
    deps.consoleRef.error(`Network error: ${err.message}`);
    throw new MailRoomExit(3);
  }
}

async function runVerify(args, deps) {
  const { flags, positional } = deps.parseMailFlags(args);
  const email = positional[0];
  const code = positional[1];
  if (!email || !code) {
    deps.consoleRef.error("Usage: lens-room verify <email> <code>");
    throw new MailRoomExit(5);
  }
  if (!/^\d{6}$/.test(code)) {
    deps.consoleRef.error("Code must be 6 digits.");
    deps.consoleRef.error(`Request one: lens-room login ${email}`);
    throw new MailRoomExit(5);
  }

  try {
    const response = await deps.mailRequest("POST", "/api/v1/mail/rooms/auth/verify", { email, code }, null);
    if (response.status === 200 || response.status === 201) {
      const payload = response.data?.data || response.data || {};
      if (!payload.apiKey) {
        deps.consoleRef.error("Error: verification response did not include a room key");
        throw new MailRoomExit(3);
      }
      const address = payload.address || email;
      saveRoomSession(deps, address, payload.apiKey);
      const sessionPath = roomSessionPath(deps);
      const next = "lens-room list";
      if (flags.pretty) {
        deps.processRef.stderr.write(`Verified ${address}. Room session saved to ${sessionPath}; Room commands now use it automatically. Next: ${next} (or create: lens-room open <name>)\n`);
      } else {
        deps.consoleRef.log(JSON.stringify({ ok: true, address, session: sessionPath, next }, null, 2));
      }
      emitHint(deps, `Next: lens-room list (or create: lens-room open <name>)`);
      return;
    }
    if (response.status === 400) {
      const message = response.data?.error || "Invalid verification";
      deps.consoleRef.error(`Verification failed: ${message}`);
      if (/invalid or expired code|too many attempts/i.test(message)) {
        deps.consoleRef.error(`Request a new code: lens-room login ${email}`);
        emitHint(deps, `Next: lens-room login ${email} (request a fresh code)`);
      } else {
        emitHint(deps, `Check the email and 6-digit code, then retry: lens-room verify ${email} <code>`);
      }
      throw new MailRoomExit(5);
    }
    handleMailError(response, "room verification", deps);
  } catch (err) {
    if (err instanceof MailRoomExit) throw err;
    deps.consoleRef.error(`Network error: ${err.message}`);
    throw new MailRoomExit(3);
  }
}

async function runRemove(args, deps) {
  const { flags, positional } = deps.parseMailFlags(args);
  const identity = requireIdentity(flags, deps);
  const room = positional[0];
  const address = positional[1];
  if (!room || !address) {
    deps.consoleRef.error("Usage: lens-room remove <room> <address> [--transfer-to <address>]");
    throw new MailRoomExit(5);
  }

  const payload = { address };
  if (flags["transfer-to"]) payload.transfer_to = flags["transfer-to"];

  try {
    const response = await deps.mailRequest("POST", `/api/v1/mail/rooms/${encodeURIComponent(room)}/remove`, payload, identity.apiKey);
    if (response.status === 200 || response.status === 201) {
      const result = resultPayload(response);
      const transferredTo = result.transferred_to || (flags["transfer-to"] ? flags["transfer-to"] : null);
      const roomDeleted = Boolean(result.room_deleted);
      if (flags.pretty) {
        if (roomDeleted) {
          deps.processRef.stderr.write(`Removed ${address}. Room "${room}" was deleted because no active members remain\n`);
        } else if (transferredTo) {
          deps.processRef.stderr.write(`Removed ${address} from room "${room}" and transferred ownership to ${transferredTo}\n`);
        } else {
          deps.processRef.stderr.write(`Removed ${address} from room "${room}"\n`);
        }
      } else {
        deps.consoleRef.log(JSON.stringify(response.data, null, 2));
      }
      if (roomDeleted) {
        emitHint(deps, `Room "${room}" and its messages were deleted because no active members remain. Next: lens-room list`);
      } else if (transferredTo) {
        emitHint(deps, `Ownership of room "${room}" transferred to ${transferredTo}. Next: lens-room members ${room}`);
      } else {
        emitHint(deps, `Next: lens-room members ${room} (or list: lens-room list)`);
      }
      return;
    }
    handleMailError(response, `remove from ${room}`, deps);
  } catch (err) {
    if (err instanceof MailRoomExit) throw err;
    deps.consoleRef.error(`Network error: ${err.message}`);
    throw new MailRoomExit(3);
  }
}

async function runLeave(args, deps) {
  const { flags, positional } = deps.parseMailFlags(args);
  const identity = requireIdentity(flags, deps);
  const room = positional[0];
  if (!room) {
    deps.consoleRef.error("Usage: lens-room leave <room> [--transfer-to <address>]");
    throw new MailRoomExit(5);
  }

  const payload = {};
  if (flags["transfer-to"]) payload.transfer_to = flags["transfer-to"];

  try {
    const response = await deps.mailRequest("POST", `/api/v1/mail/rooms/${encodeURIComponent(room)}/leave`, payload, identity.apiKey);
    if (response.status === 200 || response.status === 204) {
      const result = resultPayload(response);
      const transferredTo = result.transferred_to || (flags["transfer-to"] ? flags["transfer-to"] : null);
      const roomDeleted = Boolean(result.room_deleted);
      if (flags.pretty) {
        if (roomDeleted) {
          deps.processRef.stderr.write(`Left room "${room}". Room deleted because no active members remain\n`);
        } else if (transferredTo) {
          deps.processRef.stderr.write(`Left room "${room}" and transferred ownership to ${transferredTo}\n`);
        } else {
          deps.processRef.stderr.write(`Left room "${room}"\n`);
        }
      } else {
        deps.consoleRef.log(JSON.stringify(response.data || { ok: true }, null, 2));
      }
      if (roomDeleted) {
        emitHint(deps, `Room "${room}" and its messages were deleted because no active members remain. Next: lens-room list`);
      } else if (transferredTo) {
        emitHint(deps, `Ownership of room "${room}" transferred to ${transferredTo}. Next: lens-room members ${room}`);
      } else {
        emitHint(deps, "Next: lens-room list (see your remaining rooms)");
      }
      return;
    }
    handleMailError(response, `leave ${room}`, deps);
  } catch (err) {
    if (err instanceof MailRoomExit) throw err;
    deps.consoleRef.error(`Network error: ${err.message}`);
    throw new MailRoomExit(3);
  }
}

async function executeMailRoomCommand({ command, args, ...overrides }) {
  const deps = buildDependencies(overrides);
  const runner =
    command === "mail.room.open" ? runOpen :
    command === "mail.room.list" ? runList :
    command === "mail.room.invite" ? runInvite :
    command === "mail.room.join" ? runJoin :
    command === "mail.room.write" ? runWrite :
    command === "mail.room.read" ? runRead :
    command === "mail.room.members" ? runMembers :
    command === "mail.room.leave" ? runLeave :
    command === "mail.room.remove" ? runRemove :
    command === "mail.room.login" ? runLogin :
    command === "mail.room.verify" ? runVerify : null;

  if (!runner) return false;
  await runner(args, deps);
  return true;
}

function runMailRoomCommand({ command, args, ...overrides }) {
  return executeMailRoomCommand({ command, args, ...overrides }).catch((error) => {
    const deps = buildDependencies(overrides);
    if (error instanceof MailRoomExit) {
      emitMissingHint(deps, error.code);
      deps.processRef.exit(error.code);
      return;
    }
    deps.consoleRef.error(`Error: ${error.message}`);
    emitHint(deps, "Check the room identity and retry: lens-room list. Run: lens-room --help for commands");
    deps.processRef.exit(1);
  });
}

module.exports = {
  MAIL_ROOM_COMMANDS,
  MailRoomExit,
  executeMailRoomCommand,
  isMailRoomCommand,
  runMailRoomCommand,
};
