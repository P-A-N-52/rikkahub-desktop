import { expect, test } from "bun:test";
import { readSystemSetting } from "./system-proxy-probe";

test("the Darwin reader applies the global scutil proxy and reports PAC separately", async () => {
  const spawn = Bun.spawn;
  const body = `<dictionary> {
    HTTPEnable : 1
    HTTPProxy : loopback-proxy.invalid
    HTTPPort : 8080
    HTTPSEnable : 1
    HTTPSProxy : ::1
    HTTPSPort : 7897
    ProxyAutoConfigEnable : 1
    ProxyAutoConfigURLString : http://pac.invalid/proxy.pac
  }`;
  try {
    Bun.spawn = ((command: string[]) => {
      expect(command).toEqual(["/usr/sbin/scutil", "--proxy"]);
      return { stdout: new Response(body).body, exited: Promise.resolve(0) };
    }) as typeof Bun.spawn;
    expect(await readSystemSetting("proxy", "mac", false)).toBe("http://[::1]:7897");
    expect(await readSystemSetting("pac", "mac", false)).toBe("http://pac.invalid/proxy.pac");
    expect(await readSystemSetting("proxy", "mac", true)).toBeUndefined();
  } finally {
    Bun.spawn = spawn;
  }
});
