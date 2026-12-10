<p align="center">
  <img src="docs/banner.jpg" alt="DropMiner: earns your Twitch and Kick drops while you play" width="100%">
</p>

<p align="center">
  <a href="https://github.com/BABY-beep/DropMiner/releases/latest"><img alt="Latest version" src="https://img.shields.io/github/v/release/BABY-beep/DropMiner?label=version&style=for-the-badge&color=F2BE4B&labelColor=12172A"></a>
  <a href="https://github.com/BABY-beep/DropMiner/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/BABY-beep/DropMiner/total?label=downloads&style=for-the-badge&color=F2BE4B&labelColor=12172A"></a>
  <a href="LICENSE"><img alt="License: GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-F2BE4B?style=for-the-badge&labelColor=12172A"></a>
  <img alt="Windows 10 and 11" src="https://img.shields.io/badge/windows-10%20%26%2011-F2BE4B?style=for-the-badge&labelColor=12172A">
</p>

<h3 align="center">
  <a href="https://github.com/BABY-beep/DropMiner/releases/latest">Download the latest version</a>
</h3>

<br>

**DropMiner** (also called Drop Miner, a Twitch drops miner) is a free, open-source Windows app that earns Twitch and Kick drops for you. Add the games you care about, and it finds a stream with drops on, watches it in the background with no sound and no window, and claims the rewards when they unlock. It keeps going while you play, sleep or do anything else.

It also keeps an eye out for free stuff: paid games you can keep forever if you claim them in time, and giveaways for skins, items, DLC and betas.

All of the code is right here. Read it, build it yourself, or just download the installer.

## What it does

**Drops**
- Earns drops on **Twitch and Kick**, on several accounts at the same time
- Picks the campaigns that end soonest first, so nothing runs out on you
- **Pin** the campaigns you want most (a skin, a Rust drop...) into a queue: DropMiner earns them first, in your order, and finishes each one before moving on
- Claims rewards for you, or tells you when one is ready
- Shows every live campaign, what it gives and how long is left
- Want to see what it's watching? Open the stream in a small window, then hide it again
- Notifications on your desktop and in your Discord server

**Free games and giveaways**
- Paid games that are free to keep for a short time, from Steam, Epic Games, GOG, Ubisoft Connect, EA app, Battle.net, Riot, Xbox, itch.io and Rockstar
- A quality filter that uses Steam reviews to hide bad games
- One click opens the game in Steam, the Epic Games launcher or the Microsoft Store when you have them
- Free skins, items, DLC and betas, with links to the official page and the steps to claim them
- No raffles, surveys or anything that asks for card details

**The app**
- Starts with Windows and sits in the tray
- Updates itself
- English, French and Arabic

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/mining.jpg" alt="Mining page"><br><sub><b>Mining.</b> What each account is earning right now.</sub></td>
    <td width="50%"><img src="docs/screenshots/live-drops.jpg" alt="Live drops page"><br><sub><b>Live drops.</b> Every game with drops running on Twitch and Kick.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/free-games.jpg" alt="Free games page"><br><sub><b>Free games.</b> Paid games you can claim for free.</sub></td>
    <td width="50%"><img src="docs/screenshots/giveaways.jpg" alt="Giveaways page"><br><sub><b>Giveaways.</b> Skins, items, DLC and betas.</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/screenshots/inventory.jpg" alt="Inventory page"><br><sub><b>Inventory.</b> Everything your accounts have claimed.</sub></td>
  </tr>
</table>

## Install

1. Open the [latest release](https://github.com/BABY-beep/DropMiner/releases/latest).
2. Under **Assets**, download **DropMiner.Setup.x.x.x.exe**. The "Source code" files are the code itself; you only need them if you want to build DropMiner yourself.
3. Run the installer. If Windows shows **"Windows protected your PC"**, click **More info**, then **Run anyway**. Windows shows this for apps that aren't signed with a paid certificate yet.
4. In DropMiner, go to **Accounts** and add your Twitch or Kick account.
5. Go to **Live drops** and add the games you want. DropMiner takes it from there.

## Updates

DropMiner checks for updates by itself. When one is ready, go to **Settings > Updates** and click **Download and install**. It installs in the background and DropMiner opens again. Every version and what changed is on the [releases page](https://github.com/BABY-beep/DropMiner/releases).

## Is it safe?

You don't have to take anyone's word for it: everything DropMiner does is in this code. In short:

- **Your passwords** are only ever typed into the real twitch.tv and kick.com pages, inside the app. DropMiner never sees them.
- **Twitch** uses Twitch's own device login: you approve it yourself on twitch.tv/activate. The login is stored on your PC, encrypted by Windows.
- **Kick** uses your normal kick.com login inside a private profile for that account. Each account has its own profile, so logins never mix.
- **Watching** happens in a hidden, muted player at low quality, like a muted tab you left open. Twitch and Kick count the watch time themselves; DropMiner never fakes viewer events.
- **No analytics, no tracking.** The outside places it talks to are Twitch and Kick; a public list of drop campaigns (twitch-drops-api.sunkwi.com); the free-games sources (GamerPower, Epic Games, Steam and SteamSpy for ratings); GitHub for updates; and, only if you add one, your own Discord webhook (with wsrv.nl resizing the pictures in those messages). Your logins only ever go to Twitch and Kick.
- **Updates** only install files from this repository's releases.

One honest note: using a tool like this isn't officially allowed by Twitch or Kick, so there's a small risk to the accounts. Use it on your own accounts, and don't watch on the same account in your browser while it's mining.

## Build it yourself

You need [Node.js](https://nodejs.org) 20 or newer.

```
git clone https://github.com/BABY-beep/DropMiner.git
cd DropMiner
npm install
npm start          # run it
npm run dist       # build the installer into dist\
```

On Windows you can also double-click `start.bat` to run it, or `build.bat` to build the installer.

| File | What it does |
| --- | --- |
| `main.js` | Starts the app, the tray icon, and the connection between the window and the miners |
| `src/miner.js` | The mining loop: picks a game and campaign, notices stalls, claims rewards |
| `src/twitch/` | Twitch API and Twitch miner |
| `src/kick/` | Kick API and Kick miner |
| `src/freebies.js` | Free games and giveaways |
| `src/watcher.js` | The hidden, muted player window |
| `src/login.js` | Login windows (one private profile per account) |
| `src/notifier.js` | Desktop and Discord notifications |
| `src/updater.js` | Checks this repo's releases and installs updates |
| `src/store.js` | Settings, accounts and games, saved in `%APPDATA%\DropMiner` |
| `renderer/` | The app's interface |

## Questions

<details>
<summary><b>Do I need to keep the window open?</b></summary>
<br>
No. Close it and DropMiner keeps earning from the tray. It can also start with Windows.
</details>

<details>
<summary><b>My reward didn't arrive in the game. Why?</b></summary>
<br>
Many drops only go to your game if your game account is linked to Twitch or Kick. DropMiner tells you when an account isn't linked and gives you a button to link it.
</details>

<details>
<summary><b>Something broke after Twitch or Kick changed something.</b></summary>
<br>
Open an issue on this page with what you saw, and the log from <b>Logs</b> in the app (blur your account names if you like).
</details>

## License and credits

DropMiner is free software under the [GNU General Public License v3.0](LICENSE). You can use, study, change and share it. If you share a changed version, it has to stay under the same license, keep the original credit, and come with its code.

- Twitch query IDs based on [TwitchDropsMiner](https://github.com/DevilXD/TwitchDropsMiner).
- Free games and giveaways data from [GamerPower](https://www.gamerpower.com) and the Epic Games Store.
- Icons: [Material Design Icons](https://pictogrammers.com/library/mdi/) by Pictogrammers.
- Fonts: [Anton](https://fonts.google.com/specimen/Anton) and [DM Sans](https://fonts.google.com/specimen/DM+Sans), SIL Open Font License (license files in `renderer/fonts/`).

<p align="center"><sub>DropMiner isn't made by or affiliated with Twitch, Kick, or any game or store named here.<br>© 2026 BABY-beep</sub></p>
