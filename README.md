# CFI Job Hunter

An installable app for finding a first flight instructor job: schools by drive time, job alerts, phone call scripts, an application tracker and housing.

- App: https://frenchbear1.github.io/CFI-Job-Hunter/ (GitHub Pages, `main` branch, root folder)
- Job watcher and alerts: the Cloudflare Worker in `worker/worker.js`

There is no build step. To ship a change, edit the files, then raise the number in `version.json` and the matching `V` in `index.html`. Open copies of the app then show an "Update ready" button.

`worker/boards.json` is the starting list of job boards. The live list is in the Worker's D1 database, `cfi-job-watch`.

Board types: `page` is read by the Worker. `browser` is a board that refuses the Worker (Workday does), so the scheduled Claude search looks for its jobs on the web instead and records the result.

The app is read only for everyone else. Alerts, syncing and every setting need the owner's password, which is checked by the Worker. `worker/schema.sql` has the database tables.
