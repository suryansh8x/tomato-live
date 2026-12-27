export function docsHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Tomato Live API — Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.17.14/swagger-ui.css" />
  <style>
    body { margin: 0; background: #fafaf9; }
    .topbar { display: none; }
    .fallback { font-family: system-ui, sans-serif; max-width: 860px; margin: 28px auto; padding: 0 20px; color: #1c1917; }
    .fallback code { background: #f5f5f4; padding: 2px 6px; border-radius: 4px; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <noscript><div class="fallback"><h1>Tomato Live API</h1><p>OpenAPI specification: <a href="/openapi.json">/openapi.json</a></p></div></noscript>
  <div id="fallback" class="fallback" style="display:none">
    <h1>Tomato Live API</h1>
    <p>Swagger UI assets could not load from the CDN. The machine-readable OpenAPI 3 specification is available at <a href="/openapi.json">/openapi.json</a>.</p>
    <p>SSE tracking example: <code>curl -N -H "Authorization: Bearer &lt;token&gt;" /api/orders/&lt;id&gt;/track</code></p>
  </div>
  <script src="https://unpkg.com/swagger-ui-dist@5.17.14/swagger-ui-bundle.js" crossorigin></script>
  <script>
    (function () {
      var fallback = document.getElementById('fallback');
      if (typeof SwaggerUIBundle === 'undefined') { fallback.style.display = 'block'; return; }
      try {
        SwaggerUIBundle({
          url: '/openapi.json',
          dom_id: '#swagger-ui',
          deepLinking: true,
          displayRequestDuration: true,
          persistAuthorization: true,
          tryItOutEnabled: true
        });
      } catch (e) { fallback.style.display = 'block'; }
    })();
  </script>
</body>
</html>`;
}
