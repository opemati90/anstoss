# Anstoss internal admin console - static HTML/CSS/JS served by nginx.
# Deploy as a separate protected internal Railway service.

FROM nginx:1.27-alpine

RUN rm /etc/nginx/conf.d/default.conf

COPY docker-entrypoint.d/10-admin-basic-auth.sh /docker-entrypoint.d/10-admin-basic-auth.sh
COPY nginx.conf /etc/nginx/templates/default.conf.template
COPY src/ /usr/share/nginx/html/

ENV PORT=8080
ENV API_UPSTREAM=https://anstoss-api-production.up.railway.app
# Shared with the API (same value in its ADMIN_PROXY_KEY). Empty means the API
# ignores the forwarded visitor address and falls back to this proxy's own.
ENV ADMIN_PROXY_KEY=""
ENV NGINX_ENVSUBST_FILTER="^(PORT|API_UPSTREAM|ADMIN_PROXY_KEY)$"
EXPOSE 8080
