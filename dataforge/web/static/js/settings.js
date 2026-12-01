// Settings page: connection test.
import { $, api, make } from "./common.js";

const button = $("conn-test");
const status = $("conn-status");
const dot = $("conn-dot");
const info = $("conn-info");

async function testConnection() {
  button.disabled = true;
  button.textContent = "Testing…";
  dot.className = "conn__dot is-pending";
  status.textContent = "Connecting…";
  info.hidden = true;
  try {
    const res = await api("POST", "/api/settings/test-connection");
    if (res.ok) {
      dot.className = "conn__dot is-ok";
      status.textContent = `Connected in ${res.elapsed_ms} ms.`;
      const rows = [
        ["Server", res.info.server], ["Database", res.info.database], ["Signed in as", res.info.login],
        ["Version", `SQL Server ${res.info.version}`], ["Edition", res.info.edition],
      ];
      info.replaceChildren(...rows.flatMap(([k, v]) => {
        const wrap = make("div");
        wrap.append(make("dt", null, k), make("dd", "mono", v ?? "—"));
        return [wrap];
      }));
      info.hidden = false;
    } else {
      dot.className = "conn__dot is-error";
      status.textContent = res.error;
    }
  } catch (e) {
    dot.className = "conn__dot is-error";
    status.textContent = e.message;
  } finally {
    button.disabled = false;
    button.textContent = "Test connection";
  }
}

button?.addEventListener("click", testConnection);
