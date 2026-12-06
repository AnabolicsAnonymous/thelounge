FROM node:24-slim AS build

WORKDIR /app

# Install scripts never run, so no dependency can execute code at build time.
COPY package.json yarn.lock ./
COPY vendor ./vendor
RUN yarn install --frozen-lockfile --non-interactive --ignore-scripts

COPY . .
RUN yarn build


# Only what the server needs at run time, without the build tools.
FROM node:24-slim AS deps

WORKDIR /app

COPY package.json yarn.lock ./
COPY vendor ./vendor
RUN yarn install --frozen-lockfile --non-interactive --ignore-scripts --production


FROM node:24-slim

# tini forwards SIGTERM, so `docker stop` lets the server close its database.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends tini ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
COPY package.json index.js .thelounge_home ./
RUN chmod +x index.js && ln -s /app/index.js /usr/local/bin/thelounge

ENV THELOUNGE_HOME=/var/opt/thelounge
ENV NODE_ENV=production
ENV HOME=/tmp

# Same home and owner as the official image, so its volumes work unchanged.
# A bind-mounted home has to be owned by this uid:gid on the host.
ARG UID=1000
ARG GID=1000
RUN mkdir -p /var/opt/thelounge && chown ${UID}:${GID} /var/opt/thelounge

VOLUME ["/var/opt/thelounge"]
EXPOSE 9000

USER ${UID}:${GID}
STOPSIGNAL SIGTERM

ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["thelounge", "start"]
