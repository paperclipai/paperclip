---
name: Warm MCP Token
overview: Eigenen Branch von master anlegen und in einem Executor-Test festnageln, dass ein warmer Codex-Folgelauf den Gateway-Bearer des aktuellen Laufs schickt. Nur wenn dieser Test rot ist, die Stelle ändern, die noch den widerrufenen Bearer verwendet.
todos:
  - id: branch
    content: Branch bugfix/22521-warm-codex-gateway-token von master anlegen
    status: completed
  - id: regression
    content: "Executor-Test: warmer Codex-Folgelauf schickt Bearer B, nicht den widerrufenen Bearer A"
    status: completed
  - id: fix-if-red
    content: Nur bei rotem Test die Stelle ändern, die Lauf B noch mit Bearer A ausführt
    status: cancelled
  - id: verify
    content: Betroffene Vitest-Datei ausführen; pnpm verify nur wenn der Fix über den Test hinausgeht
    status: completed
  - id: mempalace
    content: "Mempalace-Ablage: Erkenntnisse aus diesem Plan kuratieren und im Mempalace ablegen"
    status: completed
isProject: false
---

# Warmer Codex-Lauf nutzt den aktuellen MCP-Bearer

Branch `bugfix/22521-warm-codex-gateway-token` von `master`. Kein Commit, bis du ihn verlangst.

Issue [#22521](https://github.com/paperclipai/paperclip/issues/22521): bei warmer Wiederverwendung eines lokalen Codex-Runners schlägt der erste MCP-Call mit `gateway_token_revoked` fehl. Der Token des neuen Laufs wird nie vorgezeigt, der widerrufene des vorherigen Laufs schon. Warme Sessions bleiben der Default und bleiben es.

## Was der Code heute schon tut

Seit [#21311](https://github.com/paperclipai/paperclip/pull/21311) schreibt der Runner den Gateway-Bearer nicht mehr in die Codex-`config.toml` und reicht `PAPERCLIP_NATIVE_MCP_*` nicht an den Provider weiter. Jeder Lauf mintet in [`buildPaperclipRuntimeMcpServers`](server/src/services/heartbeat/run-preparation.ts) einen eigenen Token. [`runtime-execution.ts`](server/src/services/heartbeat/runtime-execution.ts) legt ihn in die Runner-Umgebung und widerruft ihn im `finally`. [`createAssignedMcpTools`](server/src/services/native-runtime/assigned-mcp-tools.ts) schließt über genau diesen Bearer. Der warme Handler liest bei jedem Call die aktuelle Epoch:

```18984:18993:server/src/services/native-runtime/native-session-executor.ts
  const executeCurrentToolAuthority = (call) => {
    const current = sessionToolAuthorityEpochs.get(sessionScopeId);
    if (!current) throw new Error("native_session_tool_authority_unavailable");
    // ...
    return current.execute(call);
  };
```

`PAPERCLIP_NATIVE_MCP_TOKEN` steht in `GENERATED_RUNTIME_ENVIRONMENT_KEYS`, damit ein neuer Token die warme Session nicht verwirft. Genau diese Wiederverwendung ist der gemeldete Auslöser.

## Test

Ein Fall in [`native-session-executor.test.ts`](server/src/services/native-runtime/native-session-executor.test.ts), neben den bestehenden warmen Fixtures um Zeile 13477.

- Zwei `executePaperclipNativeSession`-Läufe, derselbe Agent, dieselbe Session, `lifecyclePolicy.mode: "warm"`. Sonst gleiche Konfiguration. Nur der Bearer wechselt (`token-a`, dann `token-b`).
- `createAssignedMcpTools` bleibt gemockt und liefert pro Lauf ein eigenes Tool-Objekt. `execute` merkt sich, welcher Bearer zu diesem Objekt gehört.
- Lauf A wird zugelassen und hält die Session. Danach gilt Bearer A als widerrufen: ein Call darüber schlägt fehl.
- Lauf B hängt sich an dieselbe Session. Der Test ruft den `dynamicToolHandler` auf, den das Backend von Lauf B registriert ([`dynamicToolHandler: executeCurrentToolAuthority`](server/src/services/native-runtime/native-session-executor.ts) bei Zeile 19051).
- Erwartung: der Call geht an das Tool-Objekt von Lauf B. Das Objekt von Lauf A wird nicht aufgerufen. Die warme Session bleibt offen.

Kein Postgres, kein echtes Gateway, kein laufender Codex-Prozess. Die bestehende Prüfung, dass der Bearer nicht in `config.toml` oder der Provider-Umgebung landet, bleibt unverändert.

## Wenn der Test rot ist

Nur die Bindung ändern, die den Call von Lauf B noch über Bearer A schickt. Warme Wiederverwendung nicht abschalten. Den Bearer nicht zurück in die Codex-Config schreiben. Kein `per_turn` als Workaround.

## Wenn der Test grün ist

Nur den Test auf dem Branch lassen. Kein weiterer Umbau.

## Prüfung

Die betroffene Vitest-Datei. `pnpm verify` nur, wenn der Fix über den Test hinaus Code ändert und die Auswahl ihn nicht schon abdeckt.
