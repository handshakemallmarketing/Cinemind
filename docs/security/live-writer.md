# Live writer gates

No live writer is built. This describes the gates that stand in front of one.

Text may go to a live writer only when all four are true: the server has a key (`WRITER_API_KEY`, 20 to 400 characters, no spaces, an API-only host setting); an owner has switched the live writer on for the company; an owner has marked the film as allowed; and the person chose the live writer for that job. All start off. They are checked when the job is made and again when it runs, so a switch turned off in between stops it before anything is sent (nothing charged). A closed gate never falls back to the stand-in silently.

The key is held in server memory only. It is not in the database, any reply, any error or any log line, and the owner's screen shows only whether one is present. A key that is present but malformed stops the server starting, with a sentence that does not quote it.

Today the live writer is a placeholder with no web address: it refuses before sending, so with every gate open a job fails with "nothing was sent" and charges nothing. The adapter, the single fixed address and any live test come later, each needing the owner's approval.
