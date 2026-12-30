# DemoMed patient risk scoring

Fetches every patient from the DemoMed Healthcare API, scores blood pressure, temperature and age, and produces three alert lists: high risk, fever and data quality issues.

## Run it

Requires Node.js 22 or later. There are no dependencies to install.

```bash
cp .env.example .env            # then put your API key in .env
npm test
npm run report                  # fetch, score, print, save output/report.json
npm run submit                  # dry run: shows the payload, sends nothing
npm run submit:confirm          # sends it (uses 1 of 3 attempts)
```

`submit` sends the saved report instead of fetching again, so what you reviewed is exactly what gets sent.

## Structure

| File | Responsibility |
| --- | --- |
| `src/scoring.js` | Parsing, scoring rules and alert lists. Pure functions, no I/O. |
| `src/api.js` | Authentication, retries, pagination, response shapes, submission. |
| `src/cli.js` | Commands, environment and the saved report. |

## Decisions

**Data**

- Parsing is strict. `parseFloat` would read `"101F"` as 101 and `Number("")` as 0; both are treated as invalid here.
- Clean numeric strings (`"98.6"`, `"66"`) are accepted as numbers. The brief only calls non-numeric strings invalid.
- Negative numbers are invalid. Other implausible values are not filtered, because the brief sets no limits.
- An invalid field scores 0, but the patient's other fields still count. A patient can be both high risk and a data quality issue.
- The brief leaves a gap between 99.5 and 99.6°F. A value inside it scores 0, which matches the fever list's ≥ 99.6 cutoff.

**API**

- 429, 500, 502, 503, 504, network errors, invalid JSON and bodies with no patient list are retried with exponential backoff and jitter. `Retry-After` is honored. Other errors, such as 401, fail immediately.
- Only the `{ "data": [...] }` response is documented. The alternative shapes and pagination field names in `normalizePage` are guesses at likely variants.
- If the API reports more patients than were received, the run fails. A short list would give plausible but wrong alerts.
- Submissions are retried only after a 429. After a 5xx or dropped connection, the attempt may already have been counted.

## How I verified this

**Automated: 96 tests, run with `npm test`**

- Every scoring rule at its boundaries, mixed-stage blood pressure readings, and every invalid example from the brief.
- Pagination, retries, backoff timing and response shapes, using a mocked `fetch`.
- The real CLI, run as a child process against a local HTTP server that returns a 429, a 503 and a differently shaped page.

**Checking the tests themselves**

Eleven faults were introduced one at a time: each scoring boundary shifted (for example `>= 140` to `> 140`), the high-risk cutoff lowered to 3, and submission retries allowed after a 500. At least one test failed for each.

**Edge cases tried deliberately**

- `"150/"`, `"/90"`, `"/"`, `"150/90/80"`, `"101F"`, `"70 years"`, whitespace, `NaN` and absent keys.
- Overlapping pages, a server that repeats its last page, and a total that disappears partway through.
- A failed report after a successful one.

**By hand, against the live API**

- I ran `npm run report` twice and compared the alert lists.
- I confirmed the rate limiting handling.
- I checked individual patient rows, including DEMO002, DEMO004 and DEMO005, against the scoring thresholds in the brief.
- I read through the code to check that it meets the requirements.

**Result:** the first submission scored 100%: 20/20 high-risk patients, 9/9 fever patients and 8/8 data quality issues.

**What I would test next**

- Contract tests built from recorded live responses, to replace the guessed response shapes.
- Whether a patient's fields can differ between two fetches. If so, the client should fetch several times and reconcile.
- Property-based tests for the parsers.

## AI usage

**Tool:** Claude (Anthropic). It wrote the first version of the code, the tests and this README from the assessment brief. I considered cleaning up the code, but left it as it was because the API client and CLI worked on the first try.

**What it got wrong:** I found one problem while using it. `npm run submit -- --confirm` only did a dry run in PowerShell, which drops the `--`, so the flag never reached the script. The command is now `npm run submit:confirm`, which needs no flag.

Claude found two more when it reviewed its own first version, which had passed all 94 of its tests:

1. The completeness check counted rows, not distinct patients. If two pages overlapped, the repeated rows could hide a missing patient.
2. A failed `report` left the previous `output/report.json` in place, so a confirmed submission could have sent stale results and used up an attempt.

For both, it added a failing test first and then fixed the code. The check now counts distinct patients, and `report` deletes the old file before fetching.
