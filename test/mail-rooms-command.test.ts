import { afterEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error CommonJS module without type definitions
import * as roomCommands from "../src/commands/rooms.cjs";

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const noSession = { readFileSync: vi.fn(() => { throw new Error("missing"); }) };

describe("mail room command module", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("detects room command family members", () => {
    expect(roomCommands.isMailRoomCommand("mail.room.open")).toBe(true);
    expect(roomCommands.isMailRoomCommand("mail.room.list")).toBe(true);
    expect(roomCommands.isMailRoomCommand("mail.room.invite")).toBe(true);
    expect(roomCommands.isMailRoomCommand("mail.room.join")).toBe(true);
    expect(roomCommands.isMailRoomCommand("mail.room.write")).toBe(true);
    expect(roomCommands.isMailRoomCommand("mail.room.read")).toBe(true);
    expect(roomCommands.isMailRoomCommand("mail.room.members")).toBe(true);
    expect(roomCommands.isMailRoomCommand("mail.room.leave")).toBe(true);
    expect(roomCommands.isMailRoomCommand("mail.room.remove")).toBe(true);
    expect(roomCommands.isMailRoomCommand("mail.room.login")).toBe(true);
    expect(roomCommands.isMailRoomCommand("mail.room.verify")).toBe(true);
    expect(roomCommands.isMailRoomCommand("mail.wire.open")).toBe(false);
  });


  it("sends owner remove requests for the address and prints a pretty confirmation", async () => {
    const mailRequest = vi.fn().mockResolvedValue({ status: 200, data: { ok: true, data: { removed: "reviewer@lenscli.com" } } });
    const stderr = { write: vi.fn() };

    await roomCommands.executeMailRoomCommand({
      command: "mail.room.remove",
      args: ["release-plan", "reviewer@lenscli.com", "--pretty", "--transfer-to", "new-owner@lenscli.com"],
      parseMailFlags: () => ({ flags: { pretty: true, "transfer-to": "new-owner@lenscli.com" }, positional: ["release-plan", "reviewer@lenscli.com"] }),
      resolveMailIdentity: () => ({ apiKey: "key" }),
      checkMailPermissions: vi.fn(),
      fsRef: noSession,
      mailRequest,
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit: vi.fn(), stderr },
    });

    expect(mailRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/mail/rooms/release-plan/remove",
      { address: "reviewer@lenscli.com", transfer_to: "new-owner@lenscli.com" },
      "key",
    );
    expect(stderr.write).toHaveBeenCalledWith('Removed reviewer@lenscli.com from room "release-plan" and transferred ownership to new-owner@lenscli.com\n');
  });


  it("requests a room login code without an existing identity", async () => {
    const mailRequest = vi.fn().mockResolvedValue({ status: 200, data: { ok: true, data: { sent: true } } });
    const stderr = { write: vi.fn() };

    await roomCommands.executeMailRoomCommand({
      command: "mail.room.login",
      args: ["alice@example.com", "--pretty"],
      parseMailFlags: () => ({ flags: { pretty: true }, positional: ["alice@example.com"] }),
      mailRequest,
      fsRef: noSession,
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit: vi.fn(), stderr },
    });

    expect(mailRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/mail/rooms/auth/request",
      { email: "alice@example.com" },
      null,
    );
    expect(stderr.write).toHaveBeenCalledWith("Verification code sent to alice@example.com. Run: lens-room verify alice@example.com <code>\n");
  });

  it("verifies a login code and stores the room session with 0600 mode", async () => {
    const mailRequest = vi.fn().mockResolvedValue({
      status: 200,
      data: { ok: true, data: { address: "alice@example.com", apiKey: "lm_test" } },
    });
    const writeFileSync = vi.fn();
    const mkdirSync = vi.fn();

    await roomCommands.executeMailRoomCommand({
      command: "mail.room.verify",
      args: ["alice@example.com", "123456", "--pretty"],
      parseMailFlags: () => ({ flags: { pretty: true }, positional: ["alice@example.com", "123456"] }),
      mailRequest,
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit: vi.fn(), stderr: { write: vi.fn() } },
      fsRef: { readFileSync: vi.fn(() => { throw new Error("missing"); }), writeFileSync, mkdirSync },
      osRef: { homedir: () => "/home/alice" },
      pathRef: { join: (...parts: string[]) => parts.join("/") },
    });

    expect(mailRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/mail/rooms/auth/verify",
      { email: "alice@example.com", code: "123456" },
      null,
    );
    expect(mkdirSync).toHaveBeenCalledWith("/home/alice/.lens", { recursive: true, mode: 0o700 });
    expect(writeFileSync).toHaveBeenCalledWith(
      "/home/alice/.lens/room.json",
      JSON.stringify({ address: "alice@example.com", apiKey: "lm_test" }, null, 2),
      { mode: 0o600 },
    );
  });

  it("uses a saved email room session by default, or a mail profile when --as is passed", async () => {
    const mailRequest = vi.fn().mockResolvedValue({ status: 200, data: { ok: true, data: { rooms: [] } } });
    const sessionFs = {
      readFileSync: vi.fn(() => JSON.stringify({ address: "alice@example.com", apiKey: "room-key" })),
    };
    const base = {
      command: "mail.room.list",
      args: [],
      resolveMailIdentity: () => ({ apiKey: "mail-key" }),
      checkMailPermissions: vi.fn(),
      mailRequest,
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit: vi.fn(), stderr: { write: vi.fn() } },
      fsRef: sessionFs,
      osRef: { homedir: () => "/home/alice" },
      pathRef: { join: (...parts: string[]) => parts.join("/") },
    };

    await roomCommands.executeMailRoomCommand({ ...base, parseMailFlags: () => ({ flags: {}, positional: [] }) });
    expect(mailRequest).toHaveBeenLastCalledWith("GET", "/api/v1/mail/rooms", null, "room-key");

    await roomCommands.executeMailRoomCommand({
      ...base,
      parseMailFlags: () => ({ flags: { as: "build-agent" }, positional: [] }),
    });
    expect(mailRequest).toHaveBeenLastCalledWith("GET", "/api/v1/mail/rooms", null, "mail-key");
  });

  it("preserves mail.room.open usage failure when room name is missing", async () => {
    const error = vi.fn();

    await expect(
      roomCommands.executeMailRoomCommand({
        command: "mail.room.open",
        args: [],
        parseMailFlags: () => ({ flags: {}, positional: [] }),
        resolveMailIdentity: () => ({ apiKey: "key" }),
        checkMailPermissions: vi.fn(),
      fsRef: noSession,
        consoleRef: { log: vi.fn(), error },
        processRef: { exit: vi.fn(), stderr: { write: vi.fn() } },
      }),
    ).rejects.toMatchObject({ code: 5 });

    expect(error).toHaveBeenCalledWith('Usage: lens-room open <name> [--desc "description"]');
  });

  it("preserves auth exit semantics for wrapped mail.room.list", async () => {
    const exit = vi.fn();
    const error = vi.fn();

    roomCommands.runMailRoomCommand({
      command: "mail.room.list",
      args: [],
      parseMailFlags: () => ({ flags: {}, positional: [] }),
      resolveMailIdentity: () => ({ apiKey: "key" }),
      checkMailPermissions: vi.fn(),
      fsRef: noSession,
      mailRequest: vi.fn().mockResolvedValue({ status: 401, data: { error: "bad key" } }),
      consoleRef: { log: vi.fn(), error },
      processRef: { exit, stderr: { write: vi.fn() } },
    });

    await flushMicrotasks();
    expect(error).toHaveBeenCalledWith("Auth error: bad key");
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining("Network error:"));
    expect(exit).toHaveBeenCalledWith(2);
  });

  it("does not force a success exit for wrapped mail.room.list", async () => {
    const exit = vi.fn();
    const log = vi.fn();

    roomCommands.runMailRoomCommand({
      command: "mail.room.list",
      args: [],
      parseMailFlags: () => ({ flags: {}, positional: [] }),
      resolveMailIdentity: () => ({ apiKey: "key" }),
      checkMailPermissions: vi.fn(),
      fsRef: noSession,
      mailRequest: vi.fn().mockResolvedValue({
        status: 200,
        data: { data: { rooms: [{ name: "ops", unread: 1, role: "owner" }] } },
      }),
      consoleRef: { log, error: vi.fn() },
      processRef: { exit, stderr: { write: vi.fn() } },
    });

    await flushMicrotasks();
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({ data: { rooms: [{ name: "ops", unread: 1, role: "owner" }] } }, null, 2),
    );
    expect(exit).not.toHaveBeenCalled();
  });

  it("maps --last to the read limit and hints when a room is empty", async () => {
    const mailRequest = vi.fn().mockResolvedValue({ status: 200, data: { data: { messages: [] } } });
    const stderr = { write: vi.fn() };

    await roomCommands.executeMailRoomCommand({
      command: "mail.room.read",
      args: ["ops", "--last", "5"],
      parseMailFlags: () => ({ flags: { last: "5" }, positional: ["ops"] }),
      resolveMailIdentity: () => ({ apiKey: "key" }),
      checkMailPermissions: vi.fn(),
      fsRef: noSession,
      mailRequest,
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit: vi.fn(), stderr },
    });

    expect(mailRequest).toHaveBeenCalledWith("GET", "/api/v1/mail/rooms/ops/messages?limit=5", null, "key");
    expect(stderr.write).toHaveBeenCalledWith('No messages yet. Post the first one: lens-room write ops "<message>"\n');
  });

  it("reports room deletion to the agent", async () => {
    const stderr = { write: vi.fn() };

    await roomCommands.executeMailRoomCommand({
      command: "mail.room.remove",
      args: ["ops", "alice@example.com", "--pretty"],
      parseMailFlags: () => ({ flags: { pretty: true }, positional: ["ops", "alice@example.com"] }),
      resolveMailIdentity: () => ({ apiKey: "key" }),
      checkMailPermissions: vi.fn(),
      fsRef: noSession,
      mailRequest: vi.fn().mockResolvedValue({ status: 200, data: { ok: true, data: { removed: "alice@example.com", left: "ops", room_deleted: true } } }),
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit: vi.fn(), stderr },
    });

    expect(stderr.write).toHaveBeenCalledWith('Removed alice@example.com. Room "ops" was deleted because no active members remain\n');
  });

  it("tells the agent how to request a new code when verification fails", async () => {
    const error = vi.fn();

    await expect(
      roomCommands.executeMailRoomCommand({
        command: "mail.room.verify",
        args: ["alice@example.com", "123456"],
        parseMailFlags: () => ({ flags: {}, positional: ["alice@example.com", "123456"] }),
        mailRequest: vi.fn().mockResolvedValue({ status: 400, data: { error: "Invalid or expired code" } }),
        consoleRef: { log: vi.fn(), error },
        processRef: { exit: vi.fn(), stderr: { write: vi.fn() } },
        fsRef: noSession,
      }),
    ).rejects.toMatchObject({ code: 5 });

    expect(error).toHaveBeenCalledWith("Verification failed: Invalid or expired code");
    expect(error).toHaveBeenCalledWith("Request a new code: lens-room login alice@example.com");
  });

  it("reports whether the invite email was sent", async () => {
    const log = vi.fn();
    const stderr = { write: vi.fn() };

    await roomCommands.executeMailRoomCommand({
      command: "mail.room.invite",
      args: ["ops", "alice@example.com"],
      parseMailFlags: () => ({ flags: {}, positional: ["ops", "alice@example.com"] }),
      resolveMailIdentity: () => ({ apiKey: "key" }),
      checkMailPermissions: vi.fn(),
      fsRef: noSession,
      mailRequest: vi.fn().mockResolvedValue({
        status: 200,
        data: { ok: true, data: { invited: "alice@example.com", email_sent: true } },
      }),
      consoleRef: { log, error: vi.fn() },
      processRef: { exit: vi.fn(), stderr },
    });

    expect(log).toHaveBeenCalledWith(
      JSON.stringify({ ok: true, data: { invited: "alice@example.com", email_sent: true } }, null, 2),
    );
    expect(stderr.write).toHaveBeenCalledWith("Invitation is pending. alice@example.com must join with: lens-room join ops\n");
    expect(stderr.write).toHaveBeenCalledWith(
      "If alice@example.com doesn't use lens mail, verify first: lens-room login alice@example.com, then lens-room verify alice@example.com <code>\n",
    );
  });

  it("tells the inviter to share manual steps when the invite email fails", async () => {
    const stderr = { write: vi.fn() };

    await roomCommands.executeMailRoomCommand({
      command: "mail.room.invite",
      args: ["ops", "bob@lenscli.com"],
      parseMailFlags: () => ({ flags: {}, positional: ["ops", "bob@lenscli.com"] }),
      resolveMailIdentity: () => ({ apiKey: "key" }),
      checkMailPermissions: vi.fn(),
      fsRef: noSession,
      mailRequest: vi.fn().mockResolvedValue({
        status: 200,
        data: { ok: true, data: { invited: "bob@lenscli.com", email_sent: false, email_error: "send_failed" } },
      }),
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit: vi.fn(), stderr },
    });

    expect(stderr.write).toHaveBeenCalledWith(
      "Join email was not sent (send_failed). Share the room name and ask bob@lenscli.com to join: lens-room join ops\n",
    );
    expect(stderr.write).toHaveBeenCalledWith(
      "If bob@lenscli.com doesn't use lens mail, verify first: lens-room login bob@lenscli.com, then lens-room verify bob@lenscli.com <code>\n",
    );
  });
});
