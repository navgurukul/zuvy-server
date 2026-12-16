# Admin access to mentorship Zoom sessions

3 December 2026 · For review by the engineering manager and the product owner

## Summary

Admins need to watch live mentorship sessions, so they can see who joined and when. Today they can't get in reliably. Zoom asks them to register, puts them in a waiting room, and won't let them in before the mentor starts the meeting.

The clean fix is to give admins host rights in the meeting. Zoom only allows that for people with a paid seat in our Zoom account, and most admins don't have one. As a stop-gap, mentorship meetings now let people in at any time with no waiting room. Students and admins are registered with Zoom automatically, so they skip the registration form and still appear under their own names. This document asks you to choose the long-term approach.

**Decision needed:** which option below to adopt, and whether to pay for the Zoom seat(s) it needs.

## How mentorship meetings work today (before the stop-gap)

- Each session is a Zoom meeting hosted by the mentor's Zoom account. Mentors get a paid seat from a shared pool for the length of the session.
- Registration is on: anyone opening the plain link fills in a "register to join" form first.
- The waiting room is on for everyone except the invited student.
- Nobody can enter before the mentor starts the meeting.
- So an admin pressing **Join** registered, then waited to be admitted by the mentor, and couldn't get in at all if the mentor hadn't started.

## What admins need

1. Join any live session at any time, even if the mentor or the student hasn't joined yet.
2. No registration form and no waiting room.
3. Ideally host controls, to see and manage participants.
4. Their joining and leaving must never count as the mentor or the student attending. A student's credit and the session's Completed or Missed status must not change because an admin was there.

## The Zoom constraint

Zoom gives host or co-host rights in advance (an "alternative host") **only to people with a paid (Licensed) seat in our own Zoom account.** Being an admin is a role in Zuvy, and an admin's email can be anything. When we checked on 3 December, of the org's 12 admins:

| Admins | In our Zoom account?      | Can be co-host? |
| ------ | ------------------------- | --------------- |
| 9      | No                        | No              |
| 1      | Yes, free (Basic) seat    | No              |
| 2      | Yes, paid (Licensed) seat | Yes             |

A mentor can still make anyone a co-host by hand during the meeting, but that can't be automated for people outside our account.

## Options

|                                 | A. Open meetings (stop-gap, now live)                                                                                                                                               | B. One shared "monitor" seat                                                                                                              | C. A seat for each admin                                                                      | D. Guest link only                                     |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| **How it works**                | Meetings allow joining before the mentor, with no waiting room; registration stays on, but students and admins are registered for them, so they never see the form                  | One paid Zoom user (e.g. "Zuvy Monitor") is added as co-host on every mentorship meeting; any admin's Join opens it with a one-click link | Each admin gets a paid seat in our Zoom account; Join makes them co-host under their own name | Each admin gets a personal registration link (no form) |
| **Zoom cost**                   | None                                                                                                                                                                                | 1 paid seat                                                                                                                               | 1 paid seat per admin                                                                         | None                                                   |
| **Join before mentor**          | Yes                                                                                                                                                                                 | Yes                                                                                                                                       | Yes                                                                                           | No                                                     |
| **Registration / waiting room** | None                                                                                                                                                                                | None                                                                                                                                      | None                                                                                          | No form; may wait                                      |
| **Host controls**               | No                                                                                                                                                                                  | Yes                                                                                                                                       | Yes                                                                                           | No                                                     |
| **Shows who the admin is**      | Their name + "(Zuvy admin)"                                                                                                                                                         | Always "Zuvy Monitor" (Zuvy logs which admin clicked)                                                                                     | Their own name                                                                                | Their name + "(Zuvy admin)"                            |
| **Main risks**                  | Anyone with the plain link can register themselves and get in, and students can enter before the mentor. If the meeting starts early, recording may start before the mentor arrives | Two admins watching two live sessions at once may clash on one Zoom account (to be confirmed with Zoom)                                   | Cost grows with the number of admins; seats may compete with the mentor pool                  | Doesn't meet the main need                             |
| **Engineering work**            | Done                                                                                                                                                                                | Small: create the seat, add it as co-host when booking, and add one Zoom app permission (`user:read:zak:admin`)                           | Done; the code already makes licensed admins co-host                                          | Done                                                   |

## Recommendation

**Option B, with C kept for admins who already have a paid seat.**

- One paid seat covers every admin, whatever their email, and gives host controls, joining before the mentor, and no registration or waiting room.
- Admins who already have a paid seat in our account (C) keep getting co-host under their own name automatically; that's already built.
- Once B is live, **turn the waiting room back on** for anyone not registered by us. Today anyone with the plain link can register themselves and walk in.

Before committing to B, confirm one thing with Zoom or by testing: whether one Zoom account can be co-host in two live meetings at the same time. If admins often watch several sessions at once and Zoom doesn't allow it, use C for those admins instead.

## The stop-gap now in place (option A)

- Mentorship meetings let people in at any time, even before the mentor, and have no waiting room. Classes are unchanged.
- **Registration stays on**, because a registered person joins under their own name and Zoom reports their email. That's how live status and attendance tell the student from anyone else. Without registration, everyone joins as an anonymous "Guest" (we tried this briefly and it hid who the student was).
- **Nobody sees the registration form.** The student is registered with Zoom when they book, and their Join button uses their own link. An admin is registered when they press Join and appears as "‹name› (Zuvy admin)".
- An admin with a paid seat in our account is made co-host automatically and gets host controls.
- In the Zuvy app, the Join link only appears from 10 minutes before the session.
- **Older bookings:** students booked before this change keep the plain link, which shows the registration form. Their meetings move to the new settings when the session starts or when an admin presses Join.
- **Attendance:** the end-of-session check leaves out the org's admins, super admins, and anyone named "(Zuvy admin)", and live status counts only the mentor and the booked student. Before this change, an admin in the meeting could make a no-show student look present, using up their credit.
- **Deployment:** this needs database migration 0058 and a deploy to dev. While the deployed server runs older code, it switches the waiting room back on within seconds of any change to a meeting, so testing a local server against the shared dev database doesn't work.

## Related: live attendee status

The admin pages' live status (who is in the meeting now) comes from Zoom notifications sent to our server when people join and leave. These only reach the server Zoom is configured to notify, so live status won't work until the Zoom app's notification settings point at the deployed dev and production servers with the join and leave events turned on. It can't be seen when running the app on a laptop without extra setup.

## Decisions and next steps

| Decision or task                                                                                                     | Owner               |
| -------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Choose B, C or a mix; say whether students entering before the mentor (option A) is acceptable in the meantime       | Product owner       |
| Approve the cost of the Zoom seat(s)                                                                                 | Engineering manager |
| Add the `user:read:zak:admin` permission to the Zoom app; point Zoom notifications at the dev and production servers | Zoom account admin  |
| Build option B and turn the stop-gap off                                                                             | Engineering         |
| Test once on dev with a licensed admin: join before the mentor, no form, host controls                               | QA                  |
