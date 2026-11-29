import { describe, expect, it, vi } from "vitest";
import { PgControlPlaneStore } from "../pg-store.js";

describe("PgControlPlaneStore.createProject on an instance that has not seen the organization yet", () => {
  it("re-reads the control database before reporting NOT_FOUND", async () => {
    const store = new PgControlPlaneStore({ pool: {} as never });
    const refresh = vi.spyOn(store, "refresh").mockResolvedValue(undefined);
    await expect(
      store.createProject({ organizationId: "00000000-0000-4000-8000-000000000001", slug: "x", name: "x" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("proceeds when the refresh brings the organization in", async () => {
    const store = new PgControlPlaneStore({ pool: {} as never });
    const id = "00000000-0000-4000-8000-000000000002";
    vi.spyOn(store, "refresh").mockImplementation(async () => {
      store.organizations.set(id, { id } as never);
    });
    // The fake pool has no connect(), so getting past the mirror check surfaces a different error.
    const err = await store.createProject({ organizationId: id, slug: "x", name: "x" }).catch((e: unknown) => e);
    expect((err as { code?: string }).code).not.toBe("NOT_FOUND");
  });
});
