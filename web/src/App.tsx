import { useEffect, useState } from "react";
import type { HealthResponse } from "@coldbox/shared";

type ServerState = "checking" | "ok" | "unreachable";

export function App() {
  const [server, setServer] = useState<ServerState>("checking");

  useEffect(() => {
    fetch("/api/health")
      .then((res) => (res.ok ? (res.json() as Promise<HealthResponse>) : null))
      .then((body) => setServer(body?.status === "ok" ? "ok" : "unreachable"))
      .catch(() => setServer("unreachable"));
  }, []);

  return (
    <main>
      <h1>Coldbox</h1>
      <p>Server: {server}</p>
    </main>
  );
}
