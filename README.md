# Voloshyn Personal

Bilingual Ukrainian/Slovak recruitment website with a home page, a vacancy
catalogue, an accessible application dialog, a local Python API, and Netlify
Functions for deployment.

## Run locally

Requires Python 3.10 or newer; no third-party packages are needed.

```sh
python3 server.py
```

Open <http://localhost:8000>. Applications are stored in a private SQLite
database under `~/.local/share/voloshyn-personal/`; optional CV files are stored
in its `uploads/` directory. This storage is outside the project and is never
served by the web server. Set `PORT` to change the port, `HOST` to change the
bind address (for example, `0.0.0.0` behind a secured deployment proxy),
`DATA_DIR` to select a persistent private-data location, and `JOBS_FILE` or
`SITE_CONFIG_FILE` to use alternate JSON files.

## Publish confirmed vacancies

The catalogue intentionally starts empty. Add only confirmed, current offers
to `jobs.json` (or to the file selected by `JOBS_FILE`); remove or deactivate
offers as soon as they are no longer current. The file contains an array of
objects with this shape:

```json
[
  {
    "id": "confirmed-offer-id",
    "active": true,
    "title": { "ua": "Назва посади", "sk": "Názov pozície" },
    "city": { "ua": "Місто", "sk": "Mesto" },
    "category": "production",
    "salary": { "ua": "За домовленістю", "sk": "Dohodou" },
    "salaryType": { "ua": "за місяць", "sk": "mesačne" },
    "schedule": { "ua": "Повна зайнятість", "sk": "Plný úväzok" },
    "shortDescription": {
      "ua": "Короткий підтверджений опис.",
      "sk": "Krátky potvrdený opis."
    },
    "housing": { "ua": "Умови житла", "sk": "Podmienky ubytovania" },
    "responsibilities": { "ua": ["Обов'язок"], "sk": ["Pracovná náplň"] },
    "requirements": { "ua": ["Вимога"], "sk": ["Požiadavka"] },
    "conditions": { "ua": ["Умова"], "sk": ["Podmienka"] }
  }
]
```

Supported categories are `production`, `logistics`, `automotive`,
`hospitality`, and `other`. Salary, housing, schedule, and description fields
are optional; enter only details that have been confirmed. Set `"active": false`
or remove an offer to hide it immediately.

## Editable contacts

Edit `site-config.json` to change the footer email, telephone, Instagram, and
Telegram links. Replace the setup placeholders before publishing. The privacy
dialog is a basic notice, not legal advice; have it reviewed and completed with
the agency's actual data-controller details before collecting real applications.

## Netlify deployment and application storage

Netlify builds the static site into `dist/` and publishes the functions in
`netlify/functions/`. The routes `/api/jobs`, `/api/config`, and
`/api/applications` are rewritten to the corresponding Functions. The original
Python server remains available for local development and is not included in
the published directory.

New applications are recorded in the Google Sheets `Candidates` sheet using
the server-side Service Account. Optional PDF/DOCX resumes are stored as
private blobs in the site-wide `vp-resumes` Netlify Blobs store. The sheet's
`resume_file_id` field contains the internal blob key, and `resume_link` is
left empty; no public resume URL or resume-download endpoint is created.
Application data is not newly written to `vp-applications`; that store is
retained unchanged for historical records and existing administrative tools.

Both Blobs stores use the `eu-central-1` region and strong consistency. The
stores are site-wide, not deploy-specific, so records remain available after
new deployments. Netlify Blobs keeps a store in the region selected when it is
first used; changing the region later does not move existing data. Keep the EU
setting in place unless intentionally migrating the store.

Link the Git repository to the Netlify project and let the repository's
`netlify.toml` supply the build command, publish directory, redirects, and
Function settings. Check the Netlify UI for any site-level build overrides
that would take precedence. No Blob token is required in Function environment
variables; Netlify provides the runtime credentials.

Netlify Functions and Blobs require the site to be linked to a Netlify project.
Function execution is left at Netlify's default region so deployment does not
depend on a paid compute-region feature; request processing may therefore take
place outside the EU. If EU processing is also required, Netlify documents
Frankfurt (`fra`) region selection as a Pro/Enterprise feature that can be set
in the Netlify project configuration. The Blobs stores remain explicitly
configured for `eu-central-1`.

The form accepts PDF and DOCX resumes up to 3 MiB, with a 4 MiB total request
body limit. This leaves room for multipart encoding under Netlify's buffered
Function request limit. Resume blobs have no automatic expiration or cleanup.
If writing a candidate row to Sheets fails after a resume was stored, the
Function attempts to delete that new blob.

### View, export, and delete temporary data

Use the Netlify UI at **Data & Storage → Blobs** to browse the stores and
download individual blobs. `scripts/blobs-admin.mjs` continues to manage
historical application JSON records in `vp-applications`; it does not list new
applications because those are stored in Google Sheets. Its `delete-all`
command also deletes every resume under `vp-resumes`, including resumes
associated with new sheet rows. For local, authenticated access, set
`NETLIFY_SITE_ID` to the project's ID and `NETLIFY_AUTH_TOKEN` to a Netlify
personal access token in your shell environment; do not put either value in
source control. Then run:

```sh
node scripts/blobs-admin.mjs list
node scripts/blobs-admin.mjs show <application-id>
node scripts/blobs-admin.mjs export .private-export
node scripts/blobs-admin.mjs delete <application-id>
node scripts/blobs-admin.mjs delete-all
```

`export` writes each historical application as JSON and its optional resume
as a separate file. Protect and securely store the export because it contains
personal data. Single-record deletion and deleting all records require an
interactive confirmation. Take care with `delete-all`: it deletes all resume
blobs, including those referenced by current Google Sheets rows. Netlify Blobs
data can also be inspected with the Netlify UI or the
`netlify blobs:list`, `netlify blobs:get`, and `netlify blobs:delete` CLI
commands; use the `eu-central-1` region when specifying a region explicitly.

### Run the Netlify site locally

Install dependencies and start Netlify's local development environment:

```sh
npm install
npm run dev
```

The dev command downloads Netlify CLI 27.19.0 with `npx`; no CLI package is
added to the application's dependency tree. Netlify CLI serves the static site
and emulates Functions/Blobs locally. The local Blobs store is for development
only; production records are in the site-wide store. Run the focused Function
tests with:

```sh
npm test
```

## Application storage and email

The Python API validates required fields, consent, vacancy status, and optional
PDF or DOCX content. It retains its original private SQLite/file storage for
local development. Netlify production submissions instead use Google Sheets
for application records and the site-wide `vp-resumes` Blobs store for
optional resumes, as described above. The legacy `vp-applications` store is
not used for new submissions.

Optional email notifications for the Python API can be enabled with
`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, and
`APPLICATIONS_EMAIL`. Use
`SMTP_USE_TLS=1` for STARTTLS. Keep credentials in the hosting provider's
secret manager. A notification is sent only after the database has saved an
application; email delivery failures are logged server-side and do not
misrepresent the saved application as lost.

For the Python server, deploy behind HTTPS on a production-grade
WSGI/reverse-proxy setup. Configure backups and monitoring, and replace the
sample photography with licensed agency-owned imagery as needed. External
Unsplash images are used as visual
examples; no vacancies, employers, compensation, or placement guarantees are
pre-populated.

Run the backend checks with:

```sh
python3 -m unittest -v
```
