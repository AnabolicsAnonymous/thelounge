<h1 align="center">
	<img
		width="300"
		alt="The Lounge"
		src="https://github.com/thelounge/thelounge/blob/master/client/public/img/logo-vertical-transparent-bg.svg?sanitize=true">
</h1>

<h3 align="center">
	Modern web IRC client designed for self-hosting
</h3>

<p align="center">
	<strong>
		<a href="https://thelounge.chat/">Website</a>
		•
		<a href="https://thelounge.chat/docs">Docs</a>
		•
		<a href="https://demo.thelounge.chat/">Demo</a>
    •
		<a href="https://github.com/thelounge/thelounge-docker">Docker</a>
	</strong>
</p>
<p align="center">
	<a href="https://demo.thelounge.chat/"><img
		alt="#thelounge IRC channel on Libera.Chat"
		src="https://img.shields.io/badge/Libera.Chat-%23thelounge-415364.svg?colorA=ff9e18"></a>
	<a href="https://yarn.pm/thelounge"><img
		alt="npm version"
		src="https://img.shields.io/npm/v/thelounge.svg?colorA=333a41&maxAge=3600"></a>
	<a href="https://github.com/thelounge/thelounge/actions"><img
		alt="Build Status"
		src="https://github.com/thelounge/thelounge/actions/workflows/build.yml/badge.svg"></a>
</p>

<p align="center">
	<img src="https://raw.githubusercontent.com/thelounge/thelounge.github.io/master/img/thelounge-screenshot.png" width="550">
</p>

## Overview

- **Modern features brought to IRC.** Push notifications, link previews, new message markers, and more bring IRC to the 21st century.
- **Always connected.** Remains connected to IRC servers while you are offline.
- **Cross platform.** It doesn't matter what OS you use, it just works wherever Node.js runs.
- **Responsive interface.** The client works smoothly on every desktop, smartphone and tablet.
- **Synchronized experience.** Always resume where you left off no matter what device.

To learn more about configuration, usage and features of The Lounge, take a look at [the website](https://thelounge.chat).

The Lounge is the official and community-managed fork of [Shout](https://github.com/erming/shout), by [Mattias Erming](https://github.com/erming).

## Fork features

This fork follows The Lounge's development version and adds:

- **MariaDB message storage**, next to sqlite and text logs, for very large histories or many users on one server.
- **Search** across a whole network or inside one channel, and a jump-to-message view from a result or a mention.
- **Reactions, replies and typing indicators** on networks that support them.
- **More of IRCv3:** `draft/chathistory` (missed messages after a reconnect, scrollback from the server, private chats received while offline), `draft/read-marker`, `draft/message-redaction` (`/redact`), `draft/channel-rename` (`/rename`), `draft/account-registration` (`/register`, `/verify`), `draft/metadata-2` (`/metadata`), `draft/extended-isupport`, `cap-notify`, SASL SCRAM-SHA-256, account names in the user list and network icons.
- **A Docker image** that is rebuilt on every change, and a `compose.yml` with MariaDB included. The image keeps its data in `/var/opt/thelounge` and runs as uid 1000, like the official image.
- **History importers** for soju and halloy in `scripts/`.

A feature that depends on the IRC server is only turned on when the server offers it.

## Installation and usage

The Lounge requires latest [Node.js](https://nodejs.org/) LTS version or more recent.
The [Yarn package manager](https://yarnpkg.com/) is also recommended.
If you want to install with npm, `--unsafe-perm` is required for a correct install.

### Running stable releases

Please refer to the [install and upgrade documentation on our website](https://thelounge.chat/docs/install-and-upgrade) for all available installation methods.

### Running from source

The following commands install and run the development version of The Lounge:

```sh
git clone https://github.com/AnabolicsAnonymous/thelounge.git
cd thelounge
yarn install
NODE_ENV=production yarn build
yarn start
```

When installed like this, `thelounge` executable is not created. Use `node index <command>` to run commands.

⚠️ While it is the most recent codebase, this is not production-ready! Run at
your own risk. It is also not recommended to run this as root.

### Running with Docker

The following commands start The Lounge together with MariaDB:

```sh
mkdir thelounge && cd thelounge
curl -fsSLO https://raw.githubusercontent.com/AnabolicsAnonymous/thelounge/HEAD/compose.yml
echo "DB_PASSWORD=$(openssl rand -hex 24)" > .env
docker compose up -d
docker compose exec app thelounge add yourname
```

The Lounge is then available on port 9000. For another port, run `echo "PORT=9001" >> .env` before
`docker compose up -d`. The image is rebuilt on every change to this repository; to update:

```sh
docker compose pull
docker compose up -d
```

## Migrating from The Lounge

Point this fork at your existing home folder (the one with `config.js`, `users/` and `logs/`) and start it.
Users, settings, networks and message history carry over as they are, and sqlite stays the message storage.
From source the home folder is `~/.thelounge`, as before; set `THELOUNGE_HOME` if yours is elsewhere.

- **Back up `logs/` first**, with The Lounge stopped. On the first start the sqlite history files are upgraded
  once, and The Lounge can no longer open them afterwards. To go back, put the whole backed-up folder in place.
  `tar czf thelounge-backup.tgz -C /path/to/your/thelounge/home .` copies the folder into one file.
- **Docker:** the image uses the same data folder and user as the official one. Change `image:` in your compose
  file to `ghcr.io/anabolicsanonymous/thelounge:latest` and leave everything else, including `volumes:` and
  `user:`, alone.
- **Reverse proxy:** `reverseProxy: true` takes the client address from the last `X-Forwarded-For` entry.
  Behind two proxies set `reverseProxy: 2`.

### Moving history to MariaDB

This is optional: sqlite works well for most people.

**With Docker** there is nothing to install: the `compose.yml` of this fork brings its own MariaDB. Stop your
old The Lounge (`docker compose down` in its folder keeps your data), then run these in any other folder, with
the path of your home folder in the fourth line:

```sh
mkdir thelounge-mariadb && cd thelounge-mariadb
curl -fsSLO https://raw.githubusercontent.com/AnabolicsAnonymous/thelounge/HEAD/compose.yml
echo "DB_PASSWORD=$(openssl rand -hex 24)" > .env
echo "THELOUNGE_DATA=/path/to/your/thelounge/home" >> .env
docker compose run --rm app thelounge storage migrate-mariadb
docker compose up -d
```

Your users come with the folder, so there is no need to add one. Copying takes about a minute for 200,000
messages. Two cases need one more line before `docker compose run`:

- The folder does not belong to uid 1000 (on Unraid it belongs to 99:100): `echo "THELOUNGE_USER=99:100" >> .env`.
- Your old The Lounge kept its data in a Docker volume: find its name with `docker volume ls`, and use this as
  the fourth line, with that name in place of `thelounge_data`:
  `echo "THELOUNGE_DATA=$(docker volume inspect thelounge_data -f '{{.Mountpoint}}')" >> .env`

**Without Docker**, install MariaDB (10.6 or newer, MySQL does not work) and create the database. On Debian 12
or Ubuntu 22.04 and newer, with a password of your choice (as root, leave out `sudo`):

```sh
sudo apt-get install -y mariadb-server
sudo mariadb -e "CREATE DATABASE thelounge; CREATE USER thelounge@localhost IDENTIFIED BY 'choose-a-password'; GRANT ALL ON thelounge.* TO thelounge@localhost;"
```

Add the same password to `config.js`, on a new line right after the `messageStorage` line:

```js
mariadb: {
	password: "choose-a-password",
},
```

Then stop The Lounge and, in the folder of this fork (see [Running from source](#running-from-source)), copy
the history and start it:

```sh
node index storage migrate-mariadb --update-config
node index start
```

If The Lounge runs as a service, point the service's start command at `node index start` in this folder
instead. The command copies every user's sqlite history and verifies each channel. `--update-config` switches
`messageStorage` to MariaDB once everything is copied. It can be interrupted and run again: it carries on where
it stopped and never copies a message twice. If The Lounge already stored messages in MariaDB before the copy,
it stops and asks for `--force`. The sqlite files are only read, so going back is a matter of setting
`messageStorage` back; messages received in the meantime stay in MariaDB.

A MariaDB store with more than a million messages created by an older version of this fork is upgraded with
the `storage upgrade` command (`node index storage upgrade` from source), run with The Lounge stopped.

## Development setup

Simply follow the instructions to run The Lounge from source above, on your own
fork.

Before submitting any change, make sure to:

- Read the [Contributing instructions](https://github.com/thelounge/thelounge/blob/master/.github/CONTRIBUTING.md#contributing)
- Run `yarn test` to execute linters and the test suite
  - Run `yarn format:prettier` if linting fails
- Run `yarn build:client` if you change or add anything in `client/js` or `client/components`
  - The built files will be output to `public/` by webpack
- Run `yarn build:server` if you change anything in `server/`
  - The built files will be output to `dist/` by tsc
- `yarn dev` can be used to start The Lounge with hot module reloading

To ensure that you don't commit files that fail the linting, you can install a pre-commit git hook.
Execute `yarn githooks-install` to do so.
