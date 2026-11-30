import { expect, test } from "bun:test";
import { normalizeUrl, shortUrl, serverList, newId, parseListeners, entities, answersOthers, spaceFor, listenerName,
  tunnelPort, sshDest, foundId, pinnedFor, thumbName } from "./lib.js";

test("addresses as people type them", () => {
  expect(normalizeUrl("3000")).toBe("http://localhost:3000/");
  expect(normalizeUrl(":5173/app")).toBe("http://localhost:5173/app");
  expect(normalizeUrl("localhost:5173")).toBe("http://localhost:5173/");
  expect(normalizeUrl("https://example.com/x?y=1")).toBe("https://example.com/x?y=1");
  expect(normalizeUrl("lexbox:8092")).toBe("http://lexbox:8092/");
  expect(normalizeUrl("ftp://example.com")).toBeNull();
  expect(normalizeUrl("javascript:alert(1)")).toBeNull();
  expect(normalizeUrl("file:///etc/passwd")).toBeNull();
  expect(normalizeUrl("")).toBeNull();
  expect(normalizeUrl("http://")).toBeNull();
  expect(shortUrl("http://localhost:3000/")).toBe("localhost:3000");
  expect(shortUrl("http://localhost:3000/app?x=1")).toBe("localhost:3000/app?x=1");
});

test("the pinned list keeps only whole, unrepeated servers", () => {
  const list = serverList([
    { id: "s1", url: "localhost:3000", name: " CRM " },
    { id: "s1", url: "http://localhost:4000/" },
    { id: "s2", url: "javascript:void 0" },
    { id: "s3", url: "http://localhost:5173/", machine: "lexbox", tunnel: true, named: true, name: "Shop" },
    { id: "s4", url: "http://localhost:8080/", tunnel: true },
    null, "x", { url: "http://a/" },
  ]);
  expect(list.map((s) => s.id)).toEqual(["s1", "s3", "s4"]);
  expect(list[0]).toEqual({ id: "s1", name: "CRM", named: false, url: "http://localhost:3000/", machine: null, tunnel: false });
  expect(list[1].tunnel).toBe(true);
  expect(list[2].tunnel).toBe(false); // a tunnel needs a machine
  expect(list[2].name).toBe("localhost:8080");
  expect(serverList(null)).toEqual([]);
});

test("new ids aren't taken", () => {
  let n = 0;
  const seq = [0.1, 0.1, 0.2];
  const id = newId(new Set([newId(new Set(), () => 0.1)]), () => seq[n++]);
  expect(id).not.toBe(newId(new Set(), () => 0.1));
  expect(id).toMatch(/^s[0-9a-z]{6}$/);
});

test("detect.sh lines", () => {
  const out = [
    "3213\t0.0.0.0\t1702\tnext-server (v1\t/home/c/codings/jumpops\tCornish Parachute Club &amp; Skydive",
    "3000\t127.0.0.1\t1714\tnode\t/home/c/crm\t",
    "3000\t[::1]\t1714\tnode\t/home/c/crm\tdup",
    "nope\t\t\t\t\t",
    "70000\t*\t1\tx\t\t",
    "",
  ].join("\n");
  const l = parseListeners(out);
  expect(l.map((x) => x.port)).toEqual([3000, 3213]);
  expect(l[1]).toEqual({ port: 3213, addr: "0.0.0.0", pid: 1702, program: "next-server", folder: "/home/c/codings/jumpops", title: "Cornish Parachute Club & Skydive" });
  expect(entities("Freefall Drift &amp; Separation &#8212; &#x2014; &bogus;")).toBe("Freefall Drift & Separation — — &bogus;");
});

test("who a listener answers", () => {
  for (const a of ["0.0.0.0", "*", "[::]", "::", "100.87.158.124", "100.113.182.64%tailscale0", "192.168.1.5"]) expect(answersOthers(a)).toBe(true);
  for (const a of ["127.0.0.1", "127.0.0.53%lo", "[::1]", "::1", "localhost", ""]) expect(answersOthers(a)).toBe(false);
});

test("a folder's space, on its own machine", () => {
  const spaces = [
    { name: "home", folder: "/home/c", machine: null },
    { name: "crm", folder: "/home/c/codings/crm/", machine: null },
    { name: "crm on lexbox", folder: "/home/c/codings/crm", machine: "lexbox" },
  ];
  expect(spaceFor("/home/c/codings/crm/web", null, spaces).name).toBe("crm");
  expect(spaceFor("/home/c/codings/crmx", null, spaces)).toBeNull(); // a space at home is no help
  expect(spaceFor("/home/c/codings/crmx", null, [{ name: "codings", folder: "/home/c/codings", machine: null }]).name).toBe("codings");
  expect(spaceFor("/home/c/codings/crm", "lexbox", spaces).name).toBe("crm on lexbox");
  expect(spaceFor("/srv", null, spaces)).toBeNull();
  expect(spaceFor("", null, spaces)).toBeNull();
});

test("a found server's name", () => {
  expect(listenerName({ port: 3000, title: "Daymark Café" })).toBe("Daymark Café");
  expect(listenerName({ port: 3000, title: "", program: "node", folder: "/home/c/shop/" })).toBe("node in shop");
  expect(listenerName({ port: 3000, title: "", program: "", folder: "" })).toBe("Port 3000");
});

test("tunnel ports are steady and out of the way", () => {
  const p = tunnelPort("lexbox", 5173);
  expect(p).toBe(tunnelPort("lexbox", 5173));
  expect(p).toBeGreaterThanOrEqual(41000);
  expect(p).toBeLessThan(45000);
  expect(tunnelPort("lexbox", 5174)).not.toBe(p);
});

test("ssh destinations", () => {
  expect(sshDest("lexde@lexbox")).toEqual({ dest: "lexde@lexbox", port: "" });
  expect(sshDest("me@host:2222")).toEqual({ dest: "me@host", port: "2222" });
  expect(sshDest("alienware-lan")).toEqual({ dest: "alienware-lan", port: "" });
});

test("running servers' cards", () => {
  expect(foundId(null, 3000)).toBe("f-local-3000");
  expect(foundId("Lex Box", 5173)).toBe("f-m-lex-box-5173");
  const pinned = serverList([
    { id: "s1", url: "http://localhost:3000/" },
    { id: "s2", url: "http://localhost:5173/app", machine: "lexbox", tunnel: true },
    { id: "s3", url: "http://100.87.158.124:8092/", machine: "lexbox" },
    { id: "s4", url: "https://example.com/" },
  ]);
  expect(pinnedFor(pinned, null, 3000)?.id).toBe("s1");
  expect(pinnedFor(pinned, "lexbox", 3000)).toBeNull(); // another machine's 3000
  expect(pinnedFor(pinned, "lexbox", 5173)?.id).toBe("s2");
  expect(pinnedFor(pinned, "lexbox", 8092)?.id).toBe("s3");
  expect(pinnedFor(pinned, null, 443)).toBeNull(); // example.com isn't this computer
  expect(pinnedFor(null, null, 3000)).toBeNull();
  expect(thumbName("s0a1b2c-1796001556216.jpg")).toEqual({ id: "s0a1b2c", at: 1796001556216 });
  expect(thumbName("f-m-lexbox-3101-1796001556216.jpg")).toEqual({ id: "f-m-lexbox-3101", at: 1796001556216 });
  expect(thumbName("f-local-3000-12.jpg")).toBeNull();
  expect(thumbName("notes.txt")).toBeNull();
});
