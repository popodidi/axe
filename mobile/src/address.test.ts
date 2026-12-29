import { parseAddress, validKey } from "./address";

const local = (s: string) => parseAddress(s)?.local;

test("plain HTTP is only for the names iOS treats as local", () => {
  for (const s of ["axe.local", "http://AXE.local/", "studio", "studio:7878", "10.0.0.4", "192.168.1.5:7878", "172.16.0.1", "172.31.9.9", "169.254.1.1", "127.0.0.1", "[::1]:7878", "[fe80::1]", "[fd12:3456::1]"])
    expect([s, local(s)]).toEqual([s, true]);
  for (const s of ["axe.example.com", "axe.lan", "axe.internal", "local.example.com", "notlocal", "8.8.8.8", "172.32.0.1", "172.15.0.1", "192.169.1.1", "11.0.0.1", "[2001:db8::1]", "[fec0::1]"])
    expect([s, local(s)]).toEqual([s, s === "notlocal"]);
});

test("an address that two parsers could read in two ways is refused", () => {
  for (const s of ["", " ", "axe example", "http://axe.local@evil.example", "user:pw@axe.local", "axe.local/path", "axe.local?x=1", "axe.local#x", "ftp://axe.local", "javascript:alert(1)", "2130706433", "0x7f000001", "0x7f.1", "127.1", "010.0.0.1", "10.0.0.256", "1.2.3.4.5", "axe..local", ".local", "axe.local.", "-axe.local", "axe.local:0", "axe.local:99999", "[::1", "axe.example.com\\@axe.local", "[::ffff:8.8.8.8]"])
    expect([s, parseAddress(s)]).toEqual([s, null]);
});

test("the host keeps its port and loses its scheme", () => {
  expect(parseAddress(" http://Axe.Local:7878/ ")).toEqual({ host: "axe.local:7878", local: true, typedHttp: true });
  expect(parseAddress("https://axe.example.com")).toEqual({ host: "axe.example.com", local: false, typedHttp: false });
});

test("a key fits in a header", () => {
  expect(validKey("abc.DEF-123_=")).toBe(true);
  expect(validKey("a b")).toBe(false);
  expect(validKey("a\r\nx: y")).toBe(false);
  expect(validKey("")).toBe(false);
});
