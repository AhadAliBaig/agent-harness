# File Organizer

A local web app that tidies a folder with an AI agent. It flattens every file
to the top of the folder, then a Claude agent sorts the files into new
subfolders. You see the full before and after, plus every tool call the agent
made, before anything on disk moves. Nothing changes until you click Apply.

Built on the [OpenWorker Harness SDK](https://openworker.com/docs/sdk/).

## How it works

1. **Read the folder.** The app snapshots every file and folder.
2. **Flatten (planned, not run).** The app plans moving every nested file to the
   top level and removing the emptied folders. Duplicate names get a suffix,
   e.g. `report (1).pdf`, so nothing is overwritten.
3. **Agent sorts a copy.** The agent works on an in-memory copy of the folder
   using five tools: list a directory, read a file, create a subfolder, remove
   an empty subfolder, and move a file. Reads go to the real files; nothing
   is written.
4. **You review.** Anything the agent left at the top level goes into `Other/`.
   The page shows the folder now, the folder after, and the tool call log.
5. **Apply.** The server checks the folder has not changed since the preview,
   then replays the operations one by one. It stops at the first failure and
   reports which step failed.

## Reading files

`read_file` returns at most the first 1 KiB of text, to keep token use low.
Text is extracted from PDF (`pdfjs-dist`) and Word `.docx` (`mammoth`) files
locally; only that 1 KiB is sent to the model. Scanned PDFs have no text layer,
so the agent decides from the file name.

## Confidential files

- **Protected names.** Files named `.env` or ending in `.key` are hidden from
  the agent, and every tool call that names one is rejected.
- **Key scan.** Before the agent starts, the app scans every readable file on
  your machine for known API key formats: Anthropic, OpenAI, AWS access key
  IDs, GitHub, Slack, Google, Stripe live keys and private key blocks. It reads
  text files up to 2 MiB and the first 3 pages of PDFs.
- **Redaction.** `read_file` replaces each key with `[REDACTED API KEY]` before
  the model sees the text, and marks the file as confidential.
- **Approval.** Confidential files can only be moved with
  `move_to_confidential`, which pauses the agent until you approve or decline
  in the page. Protected files, and flagged files the agent left behind, are
  proposed to you in one final approval. Anything you decline goes to `Other/`.

Only known formats are matched, so keys from other services are not caught.

![The agent paused, asking to move config.txt to Confidential because it contains a GitHub key](docs/approval.png)

A live run on the demo folder: the agent found the GitHub key in `config.txt`
and is paused until you approve the move.

## Setup

Requires Node 20 or later.

1. `npm install`
2. Copy `.env.example` to `.env` and add your Anthropic API key.
3. `npm start`, then open http://127.0.0.1:3000.

The folder box accepts a path inside your home folder (`Downloads/`) or a full
path.

## Demo folder

```sh
npm run demo
```

Builds `demo-folder/` in the repo with a messy mix of files: nested folders,
duplicate names, a resume with a misleading name, a `.env`, a `.key` file and
two files containing fake API keys. Paste the printed path into the app. Run it
again to rebuild the folder after an Apply. The fake keys are assembled when the
script runs, so the repo itself contains no key-shaped strings, and the folder
is gitignored.

## Tests

```sh
npm test
```

The tests cover flattening, the preview not touching disk, apply matching the
preview, refusing a stale preview, stopping on a failed step, symlink
detection, and PDF/Word text extraction. They do not call the model.

## Limits

- Nothing on disk changes until you click Apply. Discarding a preview leaves
  the folder exactly as it was. Once applied, though, the old subfolder
  structure is gone, so try a test folder first.
- Folders containing symlinks are refused.
- `.DS_Store` files inside subfolders are deleted so those folders can be
  removed. The top-level one is left alone.
- macOS packages such as `.app` bundles are moved whole, not flattened.
- The server listens on 127.0.0.1 only and rejects requests from other sites.
  The path checks are application-level, not an OS sandbox.
- Harness history is stored in `.state/` and can include file names and the
  text the agent read. It is gitignored.

## Claude Code skills

This app was built with Claude Code using two skills:

- **openworker-harness-builder** (`@openworkerai/openworker-harness-builder`),
  the OpenWorker team's skill for building on the Harness SDK. It is not
  included in this repo; install it separately into
  `.claude/skills/openworker-harness-builder/`.
- **frontend-design** from [anthropics/skills](https://github.com/anthropics/skills),
  used for the UI. Included in `.claude/skills/frontend-design/` with its
  Apache 2.0 license.
