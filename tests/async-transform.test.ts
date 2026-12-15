import { describe, it, expect } from "vitest";
import { k } from "../src/k";
import type { Issue } from "../src/core/result";

// Regression: async validators declared BEFORE a .transform() (or .refine(),
// which is a transform) were silently skipped by safeParseAsync, and fields
// using .transform() inside objects/arrays failed async parsing because the
// async phase re-parsed the already-transformed output.

const deny = (field: string, allowed: string) =>
  async (value: Record<string, unknown>): Promise<Issue[]> =>
    value[field] === allowed ? [] : [{ path: [field], message: "forbidden" }];

describe("asyncRefine + transform (authorization pattern)", () => {
  const schema = k
    .object({ id: k.string(), user_id: k.string() })
    .asyncRefine(deny("user_id", "owner"))
    .transform(({ user_id: _userId, ...rest }) => rest);

  it("runs the async validator declared before transform and rejects", async () => {
    const result = await schema.safeParseAsync({ id: "n1", user_id: "intruder" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.issues).toEqual([{ path: ["user_id"], message: "forbidden" }]);
    }
  });

  it("applies the transform when the async validator passes", async () => {
    const result = await schema.safeParseAsync({ id: "n1", user_id: "owner" });
    expect(result).toEqual({ success: true, data: { id: "n1" } });
  });

  it("parseAsync throws for the rejected case", async () => {
    await expect(schema.parseAsync({ id: "n1", user_id: "intruder" })).rejects.toThrow();
  });

  it("calls the validator exactly once", async () => {
    let calls = 0;
    const counted = k
      .object({ a: k.string() })
      .asyncRefine(async () => {
        calls++;
        return [];
      })
      .transform((v) => v.a);
    await counted.safeParseAsync({ a: "x" });
    expect(calls).toBe(1);
  });

  it("chained asyncRefine → transform → asyncRefine runs both, on the right values", async () => {
    const seen: unknown[] = [];
    const chained = k
      .object({ a: k.string() })
      .asyncRefine(async (v) => {
        seen.push(v);
        return [];
      })
      .transform((v) => v.a.length)
      .asyncRefine(async (n) => {
        seen.push(n);
        return n > 2 ? [] : [{ path: [], message: "too short" }];
      });

    expect(await chained.safeParseAsync({ a: "abcd" })).toEqual({ success: true, data: 4 });
    expect(seen).toEqual([{ a: "abcd" }, 4]);
    const short = await chained.safeParseAsync({ a: "ab" });
    expect(short.success).toBe(false);
  });

  it("asyncRefine followed by refine() still runs the async check", async () => {
    const refined = k
      .object({ role: k.string() })
      .asyncRefine(deny("role", "admin"))
      .refine((v) => v.role.length > 0, "empty");
    const result = await refined.safeParseAsync({ role: "guest" });
    expect(result.success).toBe(false);
  });

  it("a refine() failure inside the transform is reported as an issue", async () => {
    const refined = k
      .object({ n: k.number() })
      .asyncRefine(async () => [])
      .refine((v) => v.n > 0, "must be positive");
    const result = await refined.safeParseAsync({ n: -1 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.issues[0]?.message).toBe("must be positive");
  });
});

describe("fields with transform inside composed schemas (async)", () => {
  it("object field with transform no longer fails with a type error", async () => {
    const schema = k.object({ n: k.string().transform((s) => s.length) });
    expect(await schema.safeParseAsync({ n: "abc" })).toEqual({ success: true, data: { n: 3 } });
  });

  it("field asyncRefine after transform validates the transformed value", async () => {
    const schema = k.object({
      n: k
        .string()
        .transform((s) => s.length)
        .asyncRefine(async (len) => (len > 2 ? [] : [{ path: [], message: "short" }])),
    });
    expect((await schema.safeParseAsync({ n: "abc" })).success).toBe(true);
    const bad = await schema.safeParseAsync({ n: "ab" });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(bad.issues).toEqual([{ path: ["n"], message: "short" }]);
  });

  it("nested object with asyncRefine + transform runs its check, with full paths", async () => {
    const schema = k.object({
      inner: k
        .object({ owner: k.string() })
        .asyncRefine(deny("owner", "me"))
        .transform(() => "ok"),
    });
    const bad = await schema.safeParseAsync({ inner: { owner: "you" } });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(bad.issues).toEqual([{ path: ["inner", "owner"], message: "forbidden" }]);
    expect(await schema.safeParseAsync({ inner: { owner: "me" } })).toEqual({
      success: true,
      data: { inner: "ok" },
    });
  });

  it("array elements with asyncRefine + transform are each checked", async () => {
    const schema = k.array(
      k
        .object({ id: k.string() })
        .asyncRefine(async (v) => (v.id === "bad" ? [{ path: ["id"], message: "nope" }] : []))
        .transform((v) => v.id.toUpperCase()),
    );
    expect(await schema.safeParseAsync([{ id: "a" }, { id: "b" }])).toEqual({
      success: true,
      data: ["A", "B"],
    });
    const bad = await schema.safeParseAsync([{ id: "a" }, { id: "bad" }]);
    expect(bad.success).toBe(false);
    if (!bad.success) expect(bad.issues).toEqual([{ path: [1, "id"], message: "nope" }]);
  });

  it("case-insensitive object passes the raw field input to async fields", async () => {
    const schema = k
      .object({
        Name: k
          .string()
          .asyncRefine(async (v) => (v === "ok" ? [] : [{ path: [], message: "bad" }]))
          .transform((v) => v.toUpperCase()),
      })
      .caseInsensitive();
    expect(await schema.safeParseAsync({ name: "ok" })).toEqual({ success: true, data: { Name: "OK" } });
    expect((await schema.safeParseAsync({ name: "no" })).success).toBe(false);
  });
});

describe("wrappers around async + transform", () => {
  const guarded = k
    .string()
    .asyncRefine(async (v) => (v === "ok" ? [] : [{ path: [], message: "bad" }]))
    .transform((v) => v.length);

  it("optional skips async on undefined and checks real values", async () => {
    const schema = k.object({ v: guarded.optional() });
    expect(await schema.safeParseAsync({})).toEqual({ success: true, data: { v: undefined } });
    expect((await schema.safeParseAsync({ v: "no" })).success).toBe(false);
    expect(await schema.safeParseAsync({ v: "ok" })).toEqual({ success: true, data: { v: 2 } });
  });

  it("nullable skips async on null", async () => {
    const schema = guarded.nullable();
    expect(await schema.safeParseAsync(null)).toEqual({ success: true, data: null });
    expect((await schema.safeParseAsync("no")).success).toBe(false);
  });

  it("default value is async-validated through the inner schema", async () => {
    const okDefault = k
      .string()
      .asyncRefine(async (v) => (v === "ok" ? [] : [{ path: [], message: "bad" }]))
      .default("ok");
    expect(await okDefault.safeParseAsync(undefined)).toEqual({ success: true, data: "ok" });
    const badDefault = k
      .string()
      .asyncRefine(async (v) => (v === "ok" ? [] : [{ path: [], message: "bad" }]))
      .default("nope");
    expect((await badDefault.safeParseAsync(undefined)).success).toBe(false);
  });

  it("catch returns the fallback when the inner async check fails", async () => {
    const schema = k
      .string()
      .asyncRefine(async () => [{ path: [], message: "always" }])
      .catch("fallback");
    expect(await schema.safeParseAsync("anything")).toEqual({ success: true, data: "fallback" });
  });

  it("brand keeps running the inner async checks", async () => {
    const schema = k
      .string()
      .asyncRefine(async (v) => (v === "ok" ? [] : [{ path: [], message: "bad" }]))
      .brand("Token");
    expect((await schema.safeParseAsync("no")).success).toBe(false);
    expect((await schema.safeParseAsync("ok")).success).toBe(true);
  });
});

describe("other value-changing schemas (async)", () => {
  const guard = (expected: string) =>
    k
      .object({ owner: k.string() })
      .asyncRefine(async (v) => (v.owner === expected ? [] : [{ path: ["owner"], message: "forbidden" }]))
      .transform((v) => ({ ...v, checked: true }));

  it("preprocess runs the inner asyncRefine+transform on the preprocessed input", async () => {
    const schema = k.preprocess((v) => (typeof v === "string" ? { owner: v } : v), guard("me"));
    expect(await schema.safeParseAsync("me")).toEqual({ success: true, data: { owner: "me", checked: true } });
    expect((await schema.safeParseAsync("you")).success).toBe(false);
  });

  it("union runs the async check of the matching branch", async () => {
    const schema = k.union([k.number(), guard("me")]);
    expect(await schema.safeParseAsync(5)).toEqual({ success: true, data: 5 });
    expect((await schema.safeParseAsync({ owner: "you" })).success).toBe(false);
    expect((await schema.safeParseAsync({ owner: "me" })).success).toBe(true);
  });

  it("union stays correct under concurrent parses (no shared state)", async () => {
    const slowGuard = k
      .object({ owner: k.string() })
      .asyncRefine(async (v) => {
        await new Promise((r) => setTimeout(r, 5));
        return v.owner === "me" ? [] : [{ path: ["owner"], message: "forbidden" }];
      })
      .transform((v) => v.owner);
    const schema = k.union([slowGuard, k.number()]);
    const [a, b] = await Promise.all([
      schema.safeParseAsync({ owner: "you" }),
      schema.safeParseAsync({ owner: "me" }),
    ]);
    expect(a.success).toBe(false);
    expect(b).toEqual({ success: true, data: "me" });
  });

  it("discriminated union runs the selected branch's async check", async () => {
    const schema = k.discriminatedUnion("kind", {
      a: k
        .object({ kind: k.literal("a"), owner: k.string() })
        .asyncRefine(async (v) => (v.owner === "me" ? [] : [{ path: ["owner"], message: "forbidden" }]))
        .transform((v) => v.owner.toUpperCase()),
      b: k.object({ kind: k.literal("b") }),
    });
    expect(await schema.safeParseAsync({ kind: "a", owner: "me" })).toEqual({ success: true, data: "ME" });
    expect((await schema.safeParseAsync({ kind: "a", owner: "you" })).success).toBe(false);
  });

  it("lazy forwards to the resolved schema's async parse", async () => {
    const schema = k.lazy(() => guard("me"));
    expect((await schema.safeParseAsync({ owner: "you" })).success).toBe(false);
    expect((await schema.safeParseAsync({ owner: "me" })).success).toBe(true);
  });

  it("set and map validate async members from raw input", async () => {
    const item = k
      .string()
      .asyncRefine(async (v) => (v.startsWith("ok") ? [] : [{ path: [], message: "bad" }]))
      .transform((v) => v.length);
    expect((await k.set(item).safeParseAsync(new Set(["ok1", "ok22"]))).success).toBe(true);
    expect((await k.set(item).safeParseAsync(new Set(["ok", "no"]))).success).toBe(false);
    expect((await k.map(k.string(), item).safeParseAsync(new Map([["a", "ok"]]))).success).toBe(true);
    const badMap = await k.map(k.string(), item).safeParseAsync(new Map([["a", "no"]]));
    expect(badMap.success).toBe(false);
    if (!badMap.success) expect(badMap.issues).toEqual([{ path: [0, "value"], message: "bad" }]);
  });

  it("intersection runs every member's async check", async () => {
    const schema = k.intersection([
      guard("me"),
      k.object({ extra: k.string() }),
    ]);
    expect((await schema.safeParseAsync({ owner: "you", extra: "x" })).success).toBe(false);
    expect((await schema.safeParseAsync({ owner: "me", extra: "x" })).success).toBe(true);
  });
});
