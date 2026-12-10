const url = process.env.CRESSET_URL;
const token = process.env.CRESSET_SOURCE_TOKEN;

if (!url || !token) {
  process.exitCode = 1;
} else {
  const event = {
    host: "smoke-host",
    component: "smoke-check",
    class: "failed",
    severity: 2,
    title: "Smoke check failed",
    description: "The sample check needs attention.",
    fingerprint: `smoke-${crypto.randomUUID()}`,
  };
  try {
    let firstId;
    for (let index = 0; index < 2; index++) {
      const response = await fetch(new URL("/v1/events", url), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(15000),
      });
      const body = await response.json();
      const id = typeof body.id === "string" && /^[a-f0-9-]{36}$/.test(body.id) ? body.id : null;
      console.log(JSON.stringify({ status: response.status, id }));
      if (response.status !== (index === 0 ? 201 : 200) || id === null) process.exitCode = 1;
      if (index === 0) firstId = id;
      else if (id !== firstId) process.exitCode = 1;
    }
  } catch {
    process.exitCode = 1;
  }
}
