# Server changes

What each day's work needs on the server, newest first. Code arrives with the update
itself. This file lists the steps the code cannot do for you:

- **Migrations.** These change the database.
- **Changes made on the Roles screen.** Roles and their permissions live in the
  database, so a change made on the development machine is not on the server. It has
  to be made again there.

The update steps are the same each time. See [README.md](README.md) for the full commands.

1. Take a backup: `deploy/backup.ps1`.
2. Get the code.
3. Run the migrations as `qclab_owner` (Install, step 4).
4. Rebuild the screens and the admin files (Install, step 6).
5. Restart the web service (Install, step 9).
6. Run `deploy\run.py check --deploy`. It must say `no issues`.
7. Do the day's **On the Roles screen** steps below, signed in as an administrator.

---

## 2026-12-04

### What changed

- **Batch records.** A step can be a table: a row is written each time, for example an
  in-process check every 30 minutes, and each row can need signatures. A check point can be
  worked out by a formula from other check points. The lab keeps a library of these
  tables under Admin.
- **Dashboard.** The Trends, Workload and Equipment views are now permissions.
- **My account.** Changing one's own name, photo, phone and email is now a permission.
  Anyone can still change their own password.
- **Review.** Each result on a certificate can be marked as checked or queried at each
  review level. A level can be set to need every result checked before it is signed.
- **Wording.** A workflow's review stages are now called **review levels** on every screen,
  so they are not confused with a product's QC stages. Nothing changes in the data.
- **Menu.** Receive samples and All samples are one **Samples** link. Receiving a sample
  is the **Receive a sample** button on that page.
- **Lab records menu.** It no longer shows for sample custodians and analysts. This
  is a Roles screen change, not code: see below.
- **Certificate templates.** Each template has a **Preview** button, and so does the edit
  form, which shows the changes before they are saved. It draws a made-up certificate
  marked SPECIMEN, on the lab's letterhead, with the default workflow's signature lines
  and no QR code or integrity hash. Nothing is saved or recorded by previewing, and real
  certificates print exactly as before. It can also be printed, to check the letterhead
  on paper (see *Before real work starts*, step 6, in README.md). The edit form also shows
  the letterhead, read-only, because it is shared by every template; whoever manages
  Settings has an **Edit in Settings** link. No migration is needed.
- **Sign-in page.** The demo accounts are listed in the order the work flows, each
  with a one-line description. They appear only when `DEBUG` is on, so this changes
  nothing on the server.

The batch records and dashboard work is in commit `bd33738`. The rest of the code was
not yet committed when this note was written. Commit it before updating the server.

### Migrations (six)

| App | Migration | What it does |
| --- | --- | --- |
| accounts | `0029_dashboard_tabs` | Adds the three dashboard permissions and gives them to the System administrator only |
| accounts | `0030_profile_edit` | Adds "Edit their own profile" and gives it to the System administrator only |
| batches | `0011_tables_formulas_rows` | Tables, row sign-offs and calculated check points on batch records |
| batches | `0012_record_table_library` | The lab's library of tables, set up under Admin |
| execution | `0005_result_review` | Checked or queried marks on each result, at each review level. They are never edited or deleted |
| lims | `0021_stage_checks_each_result` | A review level can need every result checked before it is signed |

### On the Roles screen

**1. Take Lab records away from Sample custodian and Analyst.** For each of the two
roles, untick all six boxes under **Lab records**:

- See instruments
- See standards and reagents
- See methods
- See analyst qualifications
- See retained samples
- See change records

Save with this reason:

> Sample custodians and analysts do not use the Lab records registers; takes Lab records out of their menu. An analyst still picks instruments and lots on a result.

An analyst can still choose an instrument and a standard or reagent lot when entering
a result. Only the registers themselves are hidden. Other roles keep Lab records. On
Checker, Lab head and System administrator some of these boxes are locked on, because
managing a register always includes seeing it.

**2. Dashboard views.** After `0029`, only the System administrator sees **See the
Trends charts**, **See the Workload tab** and **See the Equipment tab**. Under
**Dashboard**, tick them for each role that should see them.

**3. Editing one's own profile.** After `0030`, only the System administrator can
change their own photo, phone and email. Under **My account**, tick **Edit their own
profile** for each role that should be able to.

### Check afterwards

- Sign in as a sample custodian and as an analyst. **Lab records** is not in the top bar,
  and an analyst can still enter a result with an instrument and a lot.
- Sign in as a lab head. **Lab records** is still there.
- Admin → Certificate templates → **Preview** on the default template. The specimen shows
  the lab's own letterhead and logo.
- Each role you changed shows the change, with its reason, in the role's permission history.
