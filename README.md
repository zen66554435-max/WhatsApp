# ZERO DAY WhatsApp Bot

Unofficial WhatsApp Web automation using `whatsapp-web.js`.

## Deploy on Render

- Create a Docker Web Service from this repository/branch.
- Use the included Dockerfile.
- Set the service plan to Free for a trial.
- The service exposes `/health` and prints the QR code in deploy/runtime logs.

## Pair WhatsApp

1. Open the Render service logs.
2. Find the QR printed after startup.
3. On the admin phone, open WhatsApp → Linked devices → Link a device.
4. Scan the QR privately. Never share screenshots of the QR or session files.

## Commands

- `!help`
- `!links on` / `!links off` (group admins)
- `!warn @member`
- `!clearwarn @member`
- `!kick @member` (bot must be a group admin)

The warning counts and link-filter settings are currently in memory and reset when the process restarts.

## Important hosting limitation

Render Free web services sleep after inactivity and have an ephemeral filesystem. The WhatsApp LocalAuth session may be lost on restart/sleep/redeploy, requiring a new QR scan. A periodic self-ping is not a guaranteed or policy-safe way to bypass platform sleep limits. This setup is a trial, not guaranteed 24/7 hosting.

## Security and platform notice

This project uses an unofficial WhatsApp Web client, not the official WhatsApp Business Platform. It may disconnect or lead to account restrictions. Use a number you control, follow WhatsApp's terms, and do not expose QR codes or `.wwebjs_auth` data.
