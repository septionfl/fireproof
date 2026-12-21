# Rovo Search and Chat (Teamwork Graph)

ContextGuard has a connector for Atlassian’s Teamwork Graph. It is optional. When an admin connects it, the connector sends every finding of the site to Teamwork Graph as a document. The goal is that Rovo Search can find a finding and Rovo Chat can refer to it. The connector only reads the findings: it changes none of them, and the app works the same without it.

Beside them it keeps a small state of its own in app storage: the connection, its scheduled task, the scans that it has finished, the lease of the sync that is running, and the sequence number of its last sync. To build the links it asks Atlassian for the address of the site: the GraphQL gateway first, and Jira only if the gateway gives none.

## What was shown

On a demo site, Rovo Search displayed connector documents, and a result title changed from (MHI-3) to (MHI-4) after revalidation. Rovo Chat answered from connector documents, and said that it could not tell the artifacts of two findings apart, because the documents carry no name of an artifact. The intervals observed between syncs varied from about 20 to 33 minutes; that is an observation, not a guarantee.

Not shown yet: that the verdict label of a document changes in Rovo Search when the verdict of its finding changes, and who can see the documents across the permissions of Jira projects. What a disconnect does, and what Connect does when a disconnect comes in its middle, is shown only by the tests of the connector, which run it through Atlassian’s SDK against synthetic answers.

## What a finding becomes

One finding is one document:

- Title: "ContextGuard: <claim> — <verdict>", followed by the key of the Jira work item in brackets if the finding has one, for example "ContextGuard: Dosage instructions — Confirmed conflict (MHI-2)".
- Text: the status (for example "Needs action"), the verdict, the claim with its path, the key of the Jira work item if the finding has one, the time of the last check if one was run, and the sentence "Only a passing check resolves a finding; ContextGuard doesn't change the work item's status in Jira."
- Link: the Jira work item of the finding, or the Jira site if the finding has none.

A document also has technical fields: an id made of the id of the Jira project and the id of the finding, the earliest stored time of the finding and the time of its last stored change, a sequence number, the permission "everyone", and its type (plain text). Nothing else of a finding is sent: no content of an artifact, no part of an imported bundle (so no name of an artifact or of an assessment), and no name or e-mail address of a person. A claim that ContextGuard has no name for is sent as "Custom claim", without its path.

### The sequence number

The sequence number tells Teamwork Graph which version of a document is the newer one. Every sync sends every document, all with one number of that sync: the greatest of the time at which the sync began, the time of the last stored change of each finding that it sends, and the number of the sync before plus 1, each in milliseconds. A sync stores its number in app storage before it sends anything, and a sync that cannot store it sends nothing. So every sync sends a greater number than every sync before it, also when the clock of a function is behind, or when the stored time of a finding is ahead of it.

## Connect

An admin of the Atlassian organization does this once for a site. The site needs Rovo.

1. Open Atlassian Administration, choose Apps, then the site, then "Connected apps".
2. Find ContextGuard, choose "View app details", then the tab "Connections".
3. Choose "Connect" under the connector "ContextGuard". Atlassian shows what the connector declares, including that it does not replicate permissions.
4. Wait until the first sync has run and Rovo has indexed its documents, then search in Rovo Search for "ContextGuard", or ask Rovo Chat about a finding, for example "What is the status of the ContextGuard finding for dosage instructions?".

## How a sync runs

### When a sync runs

At Connect the connector sends nothing yet: it stores the connection and asks Atlassian to run a sync at an interval of 5 minutes. When a sync runs is up to Atlassian; on the demo site the observed intervals between syncs varied from about 20 to 33 minutes, which is an observation, not a guarantee. The first run of that task sends the findings of every Jira project of the site, so the first documents can be in Rovo after the first run plus the time that Rovo needs to index. How long that is has not been measured on a tenant.

### One sync at a time

Only one sync of a connection runs at a time. A run holds a lease in app storage while it works. A run that finds the lease held sends nothing yet, and reads again whether the scan that Atlassian gave it is done: if another run finished that scan in the meantime, it reports success. Otherwise it tries the lease again every 2 seconds, and reads the connection before every try, until one minute after it began. A run that gets the lease in that time syncs, and one that does not reports a failure that Atlassian can try again.

The reads that decide whether a scan is already done, those of the task, of the connection and of the mark of the scan, are tried again when they fail, up to three times in all, and a run reads once more whether its scan is done before it reports a failure that Atlassian can try again. Other reads of the connector’s own state, such as those of the lease, of the number of the last run and of the connection before every batch, are not tried again.

### What a sync sends

A sync sends the document of every finding, in batches of at most 100, and asks Teamwork Graph to add the new ones and to take the changed ones in the place of the earlier ones. Before every batch, and before it stores anything of its own state, the run reads the connection again, and it stops when the connection was disconnected, or disconnected and connected again, since the run began. A sync deletes none: the document of a finding that is no longer in the active dataset, for example after "Reset demo data", stays in Teamwork Graph. When an admin disconnects the connector, Atlassian deletes all its documents.

### Connect, a disconnect and an update

Connect, a disconnect and an update of the connection hold the same lease as a sync, so they come one after the other and never in the middle of a sync of that connection. A disconnect first writes a mark of its own, without the lease, so that a sync that is under way stops before its next batch.

The mark holds the time at which the disconnect began and an id of that disconnect, and nothing changes or removes it. A write of the mark that fails is tried again at the same place; when app storage then answers that the place is filled, the disconnect reads the mark there and stops when it holds its own id, as the first write was stored though its answer was lost. A disconnect writes three times at most, and only until 12 seconds after it began. From then on it begins no read or write for its mark, also no read that tries a failed read again; a read or write that began earlier can end later.

A Connect stores the time at which it began and the number of marks that it found. A mark that the Connect did not find counts against its connection when its disconnect began less than 30 seconds before the Connect, or after it, by the clocks of the two functions. From the moment such a mark is written, the connection is gone for every sync and every update, whatever happens to the disconnect after that.

Once the disconnect holds the lease, it removes what the connector stored for a connection that is gone; the connection of a Connect that began 30 seconds or more after the disconnect stays. It removes the connection itself last, so a disconnect that stops on the way leaves the connection, which is gone, and a later Connect or disconnect that holds the lease removes the rest with it. It removes the other keys one at a time, each after the removal before it is done, so no removal of it is still under way when it gives the lease back.

Two Connects can get the lease in another order than they began. A Connect that finds the live connection of a Connect that began after it keeps that connection as it is, and only makes sure that its task is stored and scheduled.

## Limits of the connector

### What is sent and shown

- Every document is sent with the permission "everyone". Once Rovo shows it, a finding is visible to everyone in the Atlassian workspace, also to a person who cannot browse the Jira project of the finding: the connector does not copy the permissions of Jira projects. The admin sees this declaration at Connect. Do not connect it on a site where findings must stay inside their project.
- The connector removes no document. A finding that is gone from ContextGuard, for example after "Reset demo data", stays in Rovo with its last title and text until an admin disconnects the connector; Atlassian then deletes every document of the connection. To clear such documents, disconnect the connector and connect it again.
- The manifest asks for the scope `delete:object:jira`, although the connector deletes no document. Atlassian’s manifest reference lists the three object scopes (read, write and delete) as required for a Teamwork Graph connector, and Teamwork Graph refused the request for the schedule of a version that asked for two of them only.
- The documents of the connector do not carry "Done in Jira, not verified". A document gives the verdict of a finding. That its work item is Done in Jira without a passing check is shown in ContextGuard, and the Rovo agent of the app is given it when it reads the status of an assessment.
- Two findings of the same claim with the same verdict have the same title as long as neither has a work item, because the name of an artifact is not sent. A finding with a work item has the key of that work item at the end of its title.
- A finding without a work item links to the Jira site, not to the ContextGuard page of its project.
- The two icons of the connector are files of this repository, which Atlassian Administration loads from GitHub.

### Timing

- Rovo is behind ContextGuard. 5 minutes is the interval that the connector asks for, not a limit: the time of a sync, a sync that fails or is tried again, and the time that Rovo needs to index a document all add to it, and so does when Atlassian runs a sync (on the demo site the observed intervals varied from about 20 to 33 minutes). A change reaches Rovo only when Teamwork Graph accepts the document of the finding and takes it in the place of the earlier one. A sync that succeeds can still have documents that Teamwork Graph rejected; the log of the app has their number.
- Every sync sends every document again with a new number, also a document whose content did not change. On the demo site, Teamwork Graph accepted the seven documents of a sync that sent a new number. What Teamwork Graph does with a smaller number, or with the same number and other content, is not shown on a tenant.

### Failures

- A finding is not sent while the stored data of its project cannot be read. The findings of an assessment are not sent while the assessment names a finding by an id of another form than ContextGuard gives. The log of the app has the number of such projects and of such findings. A document that was sent before stays as it was.
- Atlassian Administration shows the connector as connected also when the connector’s own step at Connect failed. This was seen on a tenant: the admin saw no error, no sync was scheduled, and no document was sent. The only sign is a line in the log of the app. The way out is to disconnect the connector and connect it again.

### A Connect soon after a disconnect

A Connect fails when, as it decides, it finds the mark of a disconnect of the same connection that began less than 30 seconds before it, or after it, by the clocks of the two functions. The clocks can differ, so the connector cannot tell a Connect that comes less than 30 seconds after a disconnect from one that overlaps it.

By real time, a Connect up to about one minute after a disconnect can fail: the margin of 30 seconds, which the tests in `tests/connector/handlers.test.ts` check at 29 and at 30 seconds by one clock, plus the 30 seconds by which the connector assumes the clocks of the two functions differ at most. A disconnect that began after the Connect, or less than 30 seconds before it, and writes its mark only after the Connect decided, does not make the Connect fail: the Connect succeeds, and its connection is gone for every sync from that write on.

A Connect that fails before it writes stores nothing and schedules no sync. A Connect whose request for the schedule is refused, for example with a 404, has already stored the connection and its task, and schedules no sync either.

A request for the schedule that Atlassian accepted but whose answer was lost makes the Connect fail too, yet the sync is scheduled, and its runs sync: the Connect stored the connection and its task before the request, and keeps them when the request fails. The test "a schedule that Teamwork Graph refuses fails the change and is logged, and keeps the connection and its task, whose run syncs" in `tests/connector/handlers.test.ts` checks the part of the connector with a refused request: the connection and its task stay stored, and a run of the task then sends the documents of seven findings. After a Connect that fails, Atlassian Administration can still show the connector as connected (see the limit above).

#### The way out

The way out is to disconnect the connector, wait at least one minute, and connect it again. The minute is the margin of 30 seconds plus the 30 seconds by which the connector assumes two clocks differ at most; it is not a measurement on a tenant.

### A Connect, a disconnect or an update while a sync runs

A Connect, a disconnect or an update of the connection that finds the lease of a sync of the same connection held tries again every 2 seconds. It begins no try 12 seconds or more after it began, the first try included, and a disconnect writes its mark by then too. Its reads and writes of app storage and its request for the schedule add to that time.

#### Times in the simulation

The tests in `tests/connector/handlers.test.ts` that time a Connect or a disconnect give every read and write of app storage, and the request for the schedule, 400 ms; that value is chosen for the simulation, it is not a measurement. At that value, a Connect that removes what a disconnect left, with the one mark of that disconnect, and gets the lease at its last try ends 16.0 seconds after it began, within the 25 seconds of its function.

A Connect reads the marks of its connection 8 at a time, so every 8 disconnects of the same connection add one read, 0.4 seconds at 400 ms, to such a Connect: after 62 marks it ends 18.8 seconds after it began, and after 183 marks 24.8 seconds. With 184 marks it ends after 25.2 seconds, so from 184 marks on it passes the limit.

A disconnect finds the first empty place for its mark with a few reads, and under the lease it reads the marks after those that the stored connection found only up to the first one that counts against it. After 62 marks it ends 9.2 seconds after it began at 400 ms, also when the stored connection had found none of them. After 22 marks that the stored connection had not found, and with the lease got at its last try, it ends after 15.6 seconds. Each of these times is the exact value that a test asserts; they come from the simulation, not from a tenant.

#### Failures and the way out

A Connect or an update that does not get the lease in that time fails and schedules nothing; the way out is the same as above. A disconnect that does not get it fails too, and its failure is in the log of the app: its mark is written by then, so the connection is gone for every sync, and what the connector stored for the connection stays in app storage until a later Connect or disconnect of that connection that gets the lease removes it.

A disconnect that cannot write its mark within its 12 seconds or its three writes fails, and its failure is in the log of the app. Then nothing stops the runs of the connection, unless one of those writes was stored though its answer was lost. What Atlassian does with the task of a connection that it disconnected is not shown on a tenant.

A lease that was left behind (see the limit on the lease below) holds for up to 16 minutes, and a Connect in that time fails.

### A lease left behind

Only one sync of a connection runs at a time. A run that ended without giving its lease back, for example at the time limit of its function, keeps the connection from syncing for a while. 16 minutes is how long a lease holds by the clock of the function that wrote it. When the connection syncs again also depends on how far the clocks of two functions differ, on a lease whose release failed, and on when Atlassian runs the task next.

When two runs of the same scan overlap, the one that finds the lease held waits for it until one minute after it began; if the lease is still held then, it reports success only when its last read shows the scan as done. If the other run ends after that read, or the two reports reach Atlassian in another order than they were sent, Atlassian can hold a failure for a scan whose documents were sent.

### Documents sent after a disconnect

The read of the connection before every batch has a limit. The protection begins when the mark of a disconnect is stored, not when the disconnect begins. A batch of at most 100 documents, or one value of the connector’s own state, whose read came before the mark was stored can still be sent or stored after it. Nothing removes the mark, so a run that reads the connection after the mark was stored sends nothing, also when it gets the lease after a Connect that began before the disconnect. What Teamwork Graph does with documents that arrive after a disconnect is not shown on a tenant.

### Reads of a sync

The connector is built for a site with up to a few hundred findings. A sync reads the stored data of every project, and Forge counts the reads of app storage of an installation in requests of 10 KB, at most 4000 a minute; a read of more than 10 KB counts once for every 10 KB begun (Forge reference "KVS and Custom Entity Store limits").

#### Counts in the tests

The tests in `tests/connector/reads-of-a-sync.test.ts` count the reads of a sync of a site whose projects each hold the sample, 7 findings: 77 reads of a value for each project; 15 reads of the connector’s own state, and 2 more for each batch of 100 documents; and a query of the keys of the projects with their values, 59 keys for each project and 100 in a page. Taking the length of a key and its value as the size of a read, a sync of 44 such projects (308 findings) comes to 3927 requests of 10 KB, and one of 45 projects (315 findings) to 4017.

So from about 300 findings a sync can pass the limit if its reads fall within one minute. Findings with more evidence or check runs than those of the sample can need more reads, and the reads of the app’s pages in the same minute count against the same limit. These numbers come from the tests, not from a tenant.
