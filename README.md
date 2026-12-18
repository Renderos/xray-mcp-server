# xray-mcp-server

MCP remoto (Streamable HTTP, stateless) para manipular **Xray Cloud** desde Claude: pasos de tests, Test Plans, ejecuciones y estados.

## Herramientas
| Herramienta | Qué hace |
|---|---|
| `xray_get_test` | Tipo, resumen y pasos (con `step_id`) |
| `xray_add_steps` / `xray_replace_steps` | Agrega pasos / reemplaza todos |
| `xray_update_step` / `xray_remove_step` | Edita / elimina un paso |
| `xray_get_test_plan` | Tests de un Test Plan |
| `xray_add_tests_to_plan` / `xray_remove_tests_from_plan` | Reemplaza el "Add Tests" manual |
| `xray_create_test_execution` | Crea ejecución (y la vincula a un plan) |
| `xray_add_tests_to_execution` | Agrega tests a una ejecución |
| `xray_get_test_run` | Estado de un test y sus pasos en una ejecución |
| `xray_update_test_run_status` | PASSED / FAILED / etc. del test |
| `xray_update_step_status` | Estado por paso (por número o `step_id`) |
| `xray_graphql` | Query/mutation libre (casos no cubiertos) |

Todas aceptan **keys Jira** (`CSC-9920`) de cualquier proyecto; el servidor las convierte al `issueId` que exige Xray.

**Varias instancias de Jira:** la API Key de Xray pertenece a un sitio de Jira concreto, así que el mismo
servidor sirve a cualquier instancia: cada conector usa la API Key del sitio al que tiene que apuntar.

## Autenticación (sin secretos en el servidor)
El servidor **no guarda credenciales de Xray**. Cada usuario carga su propia API Key de Xray como
*OAuth Client ID / Client Secret* en su cliente MCP. El servidor actúa como servidor OAuth mínimo:
`/token` canjea esas credenciales contra Xray y devuelve el JWT de Xray (~24 h) como `access_token`;
al vencer, el cliente lo renueva con `refresh_token` reenviando las mismas credenciales. Nada se persiste.

No hay registro dinámico de clientes (DCR) a propósito: el client_id/secret **es** la API Key de Xray,
así que el cliente tiene que permitir cargarlos a mano.

## Seguridad
- Sin secretos en el servidor ni en la imagen; `/mcp` exige `Bearer <JWT de Xray>` vigente y Xray valida la firma.
- PKCE S256 obligatorio y redirect URIs en lista blanca (sin redirector abierto).
- Rate limiting por IP: `/authorize` + `/token` (fuerza bruta de API Keys) y `/mcp`.
- Cabeceras de seguridad (HSTS, nosniff, CSP, no-frame), sin `X-Powered-By`, errores sin stack trace ni
  detalles internos, `Cache-Control: no-store` en respuestas con tokens. Nunca se loguean credenciales ni tokens.
- `trust proxy` limitado a 1 salto: el cliente no puede falsear su IP con `X-Forwarded-For`.

## Variables de entorno (todas opcionales)
- `XRAY_BASE_URL`: región, p. ej. `https://eu.xray.cloud.getxray.app`.
- `PUBLIC_URL`: URL pública fija (recomendado; en Render se usa `RENDER_EXTERNAL_URL` si falta).
- `OAUTH_REDIRECT_URIS`: redirect URIs extra (coma; `*` = un segmento de ruta).
- `TRUST_PROXY`: saltos de proxy confiables (default `1`).
- `RATE_LIMIT_AUTH` (default 30 por 10 min) y `RATE_LIMIT_MCP` (default 300 por minuto), por IP.

## Local
```bash
npm install
cp .env.example .env
npm run dev
npx @modelcontextprotocol/inspector   # URL: http://localhost:3000/mcp, auth OAuth con tu Client ID/Secret de Xray
```

## Despliegue en Render (recomendado)
1. Subir este repo a GitHub/GitLab.
2. En Render: **New → Blueprint** → elegir el repo. Toma la config de [`render.yaml`](render.yaml)
   (Node 22, `npm ci --include=dev && npm run build`, `npm start`, health check en `/`).
3. No hay que cargar secretos. Opcional: `XRAY_BASE_URL` si no usás la región global.
4. La URL queda como `https://xray-mcp-xxxx.onrender.com`; el endpoint MCP es `.../mcp`.
   Con dominio propio, definir `PUBLIC_URL` con ese dominio.
- El plan `free` se duerme tras 15 min sin tráfico y la primera request puede tardar ~1 min (algunos clientes
  cortan antes): para uso diario conviene `starter`.

## Despliegue en Railway
1. Subir este repo a GitHub (o hacer un fork) y crear un servicio desde el repo.
2. No hace falta cargar variables (solo `XRAY_BASE_URL` si no usás la región global).
3. Railway detecta Node, corre `npm run build` y `npm start`. Generar dominio público.

## Despliegue en Google Cloud Run
Requiere [gcloud CLI](https://cloud.google.com/sdk/docs/install) y un proyecto de GCP con facturación.
El `Dockerfile` del repo se compila en Cloud Build (no hace falta Docker local); `.gcloudignore` evita subir `.env`.

```bash
gcloud auth login
gcloud config set project <PROYECTO>
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com

gcloud run deploy xray-mcp \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --min-instances 0 --max-instances 3 \
  --memory 256Mi --cpu 1 --concurrency 40 \
  --timeout 120
```
- `--allow-unauthenticated` es necesario: los clientes MCP no pueden autenticarse con IAM de Google. La protección la da el
  propio servidor (OAuth + JWT de Xray en cada request a `/mcp`).
- `--max-instances` acota costo y abuso. Para región de Xray distinta de la global agregar
  `--set-env-vars XRAY_BASE_URL=https://eu.xray.cloud.getxray.app`.
- La URL queda como `https://xray-mcp-<hash>.<region>.run.app`; no hace falta `PUBLIC_URL` (Cloud Run envía
  `X-Forwarded-Proto` y el servidor usa `trust proxy`). Para dominio propio: `gcloud run domain-mappings create`.
- Redeploy: repetir el mismo `gcloud run deploy`.

## Conectar desde clientes de IA
Funciona con cualquier cliente MCP que soporte **Streamable HTTP + OAuth con client_id/secret manual**.
En todos: URL = `https://<tu-dominio>/mcp`, **Client ID** = `client_id` de tu API Key de Xray,
**Client Secret** = su `client_secret`.

| Cliente | Dónde se configura | Callback permitido |
|---|---|---|
| Claude (web/escritorio/móvil) | *Settings → Connectors → Add custom connector → Advanced settings* | `claude.ai` / `claude.com` |
| Claude Code, Gemini CLI, MCP Inspector, otros CLIs | Config MCP del cliente (OAuth en `localhost`) | `http://localhost:*` |
| ChatGPT | *Settings → Apps & Connectors* (developer mode) → conector con OAuth | `chatgpt.com` |
| VS Code / GitHub Copilot | `mcp.json`; pide Client ID/Secret al no haber DCR | `vscode.dev` / loopback |
| Cursor, Windsurf | `mcp.json` del cliente | `cursor://`, `windsurf://` |

Si un cliente usa otro callback (p. ej. Copilot Studio / Power Platform), agregarlo en `OAUTH_REDIRECT_URIS`;
el error `redirect_uri no permitido` indica cuál falta.

## Licencia
[MIT](LICENSE)
