import { describe, expect, test } from "bun:test";
import { parseMacosProxySettings } from "./system-proxy-probe";
import { redactProxyForLog } from "./net";

const dictionary = (fields: Record<string, string | number>) =>
  `<dictionary> {\n${Object.entries(fields).map(([key, value]) => `  ${key} : ${value}`).join("\n")}\n}`;

describe("macOS current system proxy settings", () => {
  test.each(["", "<dictionary> {\n}", "HTTPEnable : 1\nHTTPProxy : proxy.invalid\nHTTPPort : 8080"])(
    "missing global configuration is direct: %s", (output) => {
      expect(parseMacosProxySettings(output)).toEqual({ proxy: undefined, pac: undefined });
    },
  );

  test("prefers the HTTPS CONNECT endpoint and falls back to enabled HTTP", () => {
    const settings = { HTTPEnable: 1, HTTPProxy: "http-proxy.invalid", HTTPPort: 8080,
      HTTPSEnable: 1, HTTPSProxy: "https-proxy.invalid", HTTPSPort: 8443 };
    expect(parseMacosProxySettings(dictionary(settings)).proxy).toBe("http://https-proxy.invalid:8443");
    expect(parseMacosProxySettings(dictionary({ ...settings, HTTPSEnable: 0 })).proxy)
      .toBe("http://http-proxy.invalid:8080");
    expect(parseMacosProxySettings(dictionary({ ...settings, HTTPSPort: 0 })).proxy)
      .toBe("http://http-proxy.invalid:8080");
  });

  test.each(["::1", "[::1]", "2001:db8::7"])("accepts IPv6 proxy host %s", (host) => {
    expect(parseMacosProxySettings(dictionary({ HTTPEnable: 1, HTTPProxy: host, HTTPPort: 7897 })).proxy)
      .toBe(`http://[${host.replace(/^\[|\]$/g, "")}]:7897`);
  });

  test.each(["", "proxy.invalid:8080", "http://proxy.invalid", "socks5://proxy.invalid", "user:secret@proxy.invalid",
    "proxy.invalid/path", "proxy.invalid?query", "proxy.invalid#hash", "proxy.invalid\\path", "bad host",
    "[not-ipv6]", "[::1", "fe80::1%en0", "%70roxy.invalid", "proxy\u0000.invalid"])(
    "rejects malformed or credential-bearing host %s", (host) => {
      expect(parseMacosProxySettings(dictionary({ HTTPEnable: 1, HTTPProxy: host, HTTPPort: 7897 })).proxy)
        .toBeUndefined();
    },
  );

  test.each(["", "0", "65536", "-1", "7897.5", "7897junk", "Infinity"])("rejects invalid port %s", (port) => {
    expect(parseMacosProxySettings(dictionary({ HTTPEnable: 1, HTTPProxy: "localhost", HTTPPort: port })).proxy)
      .toBeUndefined();
  });

  test("disabled and SOCKS-only endpoints never become an HTTP proxy", () => {
    expect(parseMacosProxySettings(dictionary({ HTTPEnable: 0, HTTPProxy: "localhost", HTTPPort: 7897,
      HTTPSEnable: 0, HTTPSProxy: "localhost", HTTPSPort: 7897,
      SOCKSEnable: 1, SOCKSProxy: "localhost", SOCKSPort: 7897 })).proxy).toBeUndefined();
  });

  test("ignores scoped and supplemental dictionaries, including their PAC settings", () => {
    const nested = `<dictionary> {
      __SCOPED__ : <dictionary> {
        en0 : <dictionary> {
          HTTPEnable : 1
          HTTPProxy : scoped.invalid
          HTTPPort : 8000
          ProxyAutoConfigEnable : 1
          ProxyAutoConfigURLString : http://scoped.invalid/proxy.pac
        }
      }
      __SUPPLEMENTAL__ : <array> {
        0 : <dictionary> {
          HTTPSEnable : 1
          HTTPSProxy : supplemental.invalid
          HTTPSPort : 8001
        }
      }
      ExceptionsList : <array> {
        0 : localhost
      }
      HTTPEnable : 1
      HTTPProxy : global.invalid
      HTTPPort : 8002
    }`;
    expect(parseMacosProxySettings(nested)).toEqual({ proxy: "http://global.invalid:8002", pac: undefined });
    expect(parseMacosProxySettings(nested.replace("HTTPProxy : global.invalid", "HTTPProxy : ")).proxy)
      .toBeUndefined();
  });

  test("PAC and WPAD are enabled diagnostics only; disabled stale URLs are ignored", () => {
    const url = "http://pac.invalid/proxy.pac";
    expect(parseMacosProxySettings(dictionary({ ProxyAutoConfigEnable: 1, ProxyAutoConfigURLString: url })))
      .toEqual({ proxy: undefined, pac: url });
    expect(parseMacosProxySettings(dictionary({ ProxyAutoConfigEnable: 0, ProxyAutoConfigURLString: url })).pac)
      .toBeUndefined();
    expect(parseMacosProxySettings(dictionary({ ProxyAutoDiscoveryEnable: 1 })).pac).toBe("wpad");
    expect(parseMacosProxySettings(dictionary({ ProxyAutoConfigEnable: 1 })).pac).toBe("pac");
    expect(parseMacosProxySettings(dictionary({ ProxyAutoConfigEnable: 0, ProxyAutoDiscoveryEnable: 0 })).pac)
      .toBeUndefined();
  });

  test("logs hide both credentials, including malformed URLs", () => {
    expect(redactProxyForLog("http://test-user:test-password@proxy.invalid:8080"))
      .toBe("http://***:***@proxy.invalid:8080/");
    expect(redactProxyForLog("http://test-user@proxy.invalid:8080"))
      .toBe("http://***@proxy.invalid:8080/");
    expect(redactProxyForLog("http://test-user:test-password@[bad"))
      .toBe("[invalid proxy URL]");
  });
});
