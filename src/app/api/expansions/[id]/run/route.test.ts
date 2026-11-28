import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type FnMock = ReturnType<typeof vi.fn>;

type PrismaMock = {
  expansion: {
    findUnique: FnMock;
    update: FnMock;
    updateMany: FnMock;
  };
  tile: {
    findUnique: FnMock;
    findMany: FnMock;
  };
  lock: {
    deleteMany: FnMock;
  };
  $transaction: FnMock;
};

vi.mock("@/lib/prisma", () => ({
  prisma: {
    expansion: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    tile: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    lock: {
      deleteMany: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock("@/lib/image-gen", () => ({
  getImageGenProvider: vi.fn(),
}));

vi.mock("@/lib/sse-emitter", () => ({
  emitRoomEvent: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getUserIdFromSession: vi.fn(),
}));

async function getMocks() {
  const [prismaModule, imageGenModule, sseModule, authModule] = await Promise.all([
    import("@/lib/prisma"),
    import("@/lib/image-gen"),
    import("@/lib/sse-emitter"),
    import("@/lib/auth"),
  ]);

  return {
    prismaMock: prismaModule.prisma as unknown as PrismaMock,
    getImageGenProviderMock: vi.mocked(imageGenModule.getImageGenProvider) as unknown as FnMock,
    emitRoomEventMock: vi.mocked(sseModule.emitRoomEvent) as unknown as FnMock,
    getUserIdFromSessionMock: vi.mocked(authModule.getUserIdFromSession) as unknown as FnMock,
  };
}

describe("POST /api/expansions/:id/run", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.resetAllMocks();
    const { getUserIdFromSessionMock } = await getMocks();
    getUserIdFromSessionMock.mockResolvedValue("user-1");
  });

  it("updates expansion to DONE on successful image generation", async () => {
    const { prismaMock, getImageGenProviderMock, emitRoomEventMock } = await getMocks();

    const generateMock = vi.fn().mockResolvedValue({ imagePath: "/generated/new.png" });
    getImageGenProviderMock.mockReturnValue({
      generate: generateMock,
    });

    prismaMock.expansion.findUnique.mockResolvedValue({
      id: "exp-1",
      roomId: "room-1",
      fromTileId: "tile-1",
      direction: "E",
      promptJson: JSON.stringify({ text: "sunset" }),
      status: "QUEUED",
      targetX: 1,
      targetY: 0,
      createdByUserId: "user-1",
      room: { ownerUserId: "user-1" },
    });
    prismaMock.tile.findUnique.mockResolvedValue({
      id: "tile-1",
      imageUrl: "/placeholder.png",
    });
    prismaMock.tile.findMany.mockResolvedValue([]);
    prismaMock.expansion.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.expansion.update.mockResolvedValue({
      id: "exp-1",
      status: "DONE",
      resultImageUrl: "/generated/new.png",
    });

    const { POST } = await import("./route");
    const req = new NextRequest("http://localhost/api/expansions/exp-1/run", {
      method: "POST",
    });

    const res = await POST(req, { params: Promise.resolve({ id: "exp-1" }) });
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.status).toBe("DONE");
    expect(prismaMock.expansion.updateMany).toHaveBeenCalledWith({
      where: { id: "exp-1", status: "QUEUED" },
      data: { status: "RUNNING" },
    });
    expect(prismaMock.expansion.update).toHaveBeenCalledTimes(1);
    expect(emitRoomEventMock).toHaveBeenCalledWith("room-1", "room_update");
  });

  it("marks expansion as FAILED and releases lock on provider error", async () => {
    const { prismaMock, getImageGenProviderMock } = await getMocks();

    const generateMock = vi.fn().mockRejectedValue(new Error("OpenAI down"));
    getImageGenProviderMock.mockReturnValue({
      generate: generateMock,
    });

    prismaMock.expansion.findUnique.mockResolvedValue({
      id: "exp-1",
      roomId: "room-1",
      fromTileId: "tile-1",
      direction: "E",
      promptJson: JSON.stringify({ text: "sunset" }),
      status: "QUEUED",
      targetX: 1,
      targetY: 0,
      createdByUserId: "user-1",
      room: { ownerUserId: "user-1" },
    });
    prismaMock.tile.findUnique.mockResolvedValue({
      id: "tile-1",
      imageUrl: "/placeholder.png",
    });
    prismaMock.tile.findMany.mockResolvedValue([]);
    prismaMock.expansion.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.lock.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.$transaction.mockResolvedValue([]);

    const { POST } = await import("./route");
    const req = new NextRequest("http://localhost/api/expansions/exp-1/run", {
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "application/json" },
    });

    const res = await POST(req, { params: Promise.resolve({ id: "exp-1" }) });
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json.error).toBe("Image generation failed");
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it.each(["{", "[]"])("returns 400 for invalid request body %s", async (body) => {
    const { prismaMock, getImageGenProviderMock } = await getMocks();
    const { POST } = await import("./route");
    const req = new NextRequest("http://localhost/api/expansions/exp-1/run", {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json" },
    });

    const res = await POST(req, { params: Promise.resolve({ id: "exp-1" }) });

    expect(res.status).toBe(400);
    expect(prismaMock.expansion.findUnique).not.toHaveBeenCalled();
    expect(getImageGenProviderMock).not.toHaveBeenCalled();
  });

  it("returns 404 when the expansion does not exist", async () => {
    const { prismaMock, getImageGenProviderMock } = await getMocks();
    prismaMock.expansion.findUnique.mockResolvedValue(null);
    const { POST } = await import("./route");
    const req = new NextRequest("http://localhost/api/expansions/exp-1/run", {
      method: "POST",
    });

    const res = await POST(req, { params: Promise.resolve({ id: "exp-1" }) });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Expansion not found" });
    expect(prismaMock.tile.findUnique).not.toHaveBeenCalled();
    expect(getImageGenProviderMock).not.toHaveBeenCalled();
  });

  it("returns 404 when the source tile does not exist", async () => {
    const { prismaMock, getImageGenProviderMock } = await getMocks();
    prismaMock.expansion.findUnique.mockResolvedValue({
      createdByUserId: "user-1",
      fromTileId: "tile-1",
    });
    prismaMock.tile.findUnique.mockResolvedValue(null);
    const { POST } = await import("./route");
    const req = new NextRequest("http://localhost/api/expansions/exp-1/run", {
      method: "POST",
    });

    const res = await POST(req, { params: Promise.resolve({ id: "exp-1" }) });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Source tile not found" });
    expect(prismaMock.expansion.updateMany).not.toHaveBeenCalled();
    expect(getImageGenProviderMock).not.toHaveBeenCalled();
  });

  it("returns 403 when user is neither expansion creator nor room owner", async () => {
    const { prismaMock } = await getMocks();

    prismaMock.expansion.findUnique.mockResolvedValue({
      id: "exp-1",
      roomId: "room-1",
      fromTileId: "tile-1",
      direction: "E",
      promptJson: JSON.stringify({ text: "sunset" }),
      status: "QUEUED",
      targetX: 1,
      targetY: 0,
      createdByUserId: "user-other",
      room: { ownerUserId: "user-owner" },
    });

    const { POST } = await import("./route");
    const req = new NextRequest("http://localhost/api/expansions/exp-1/run", {
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "application/json" },
    });

    const res = await POST(req, { params: Promise.resolve({ id: "exp-1" }) });
    const json = await res.json();

    expect(res.status).toBe(403);
    expect(json.error).toBe("Not authorized to run this expansion");
  });

  it("allows room owner to run expansion created by another user", async () => {
    const { prismaMock, getImageGenProviderMock } = await getMocks();

    const generateMock = vi.fn().mockResolvedValue({ imagePath: "/generated/new.png" });
    getImageGenProviderMock.mockReturnValue({ generate: generateMock });

    prismaMock.expansion.findUnique.mockResolvedValue({
      id: "exp-1",
      roomId: "room-1",
      fromTileId: "tile-1",
      direction: "E",
      promptJson: JSON.stringify({ text: "sunset" }),
      status: "QUEUED",
      targetX: 1,
      targetY: 0,
      createdByUserId: "user-other",
      room: { ownerUserId: "user-1" },
    });
    prismaMock.tile.findUnique.mockResolvedValue({
      id: "tile-1",
      imageUrl: "/placeholder.png",
    });
    prismaMock.tile.findMany.mockResolvedValue([]);
    prismaMock.expansion.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.expansion.update.mockResolvedValue({
      id: "exp-1",
      status: "DONE",
      resultImageUrl: "/generated/new.png",
    });

    const { POST } = await import("./route");
    const req = new NextRequest("http://localhost/api/expansions/exp-1/run", {
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "application/json" },
    });

    const res = await POST(req, { params: Promise.resolve({ id: "exp-1" }) });
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.status).toBe("DONE");
  });

  it("returns 409 when expansion is no longer in QUEUED status (TOCTOU guard)", async () => {
    const { prismaMock, getImageGenProviderMock } = await getMocks();

    const generateMock = vi.fn();
    getImageGenProviderMock.mockReturnValue({ generate: generateMock });

    prismaMock.expansion.findUnique.mockResolvedValue({
      id: "exp-1",
      roomId: "room-1",
      fromTileId: "tile-1",
      direction: "E",
      promptJson: JSON.stringify({ text: "sunset" }),
      status: "QUEUED",
      targetX: 1,
      targetY: 0,
      createdByUserId: "user-1",
      room: { ownerUserId: "user-1" },
    });
    prismaMock.tile.findUnique.mockResolvedValue({
      id: "tile-1",
      imageUrl: "/placeholder.png",
    });
    prismaMock.tile.findMany.mockResolvedValue([]);
    prismaMock.expansion.updateMany.mockResolvedValue({ count: 0 });

    const { POST } = await import("./route");
    const req = new NextRequest("http://localhost/api/expansions/exp-1/run", {
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "application/json" },
    });

    const res = await POST(req, { params: Promise.resolve({ id: "exp-1" }) });
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toBe("Expansion is not in QUEUED status");
    expect(generateMock).not.toHaveBeenCalled();
  });

  it("returns 401 when no authenticated session exists", async () => {
    const { getUserIdFromSessionMock } = await getMocks();
    getUserIdFromSessionMock.mockResolvedValue(null);

    const { POST } = await import("./route");
    const req = new NextRequest("http://localhost/api/expansions/exp-1/run", {
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "application/json" },
    });

    const res = await POST(req, { params: Promise.resolve({ id: "exp-1" }) });

    expect(res.status).toBe(401);
  });
});
