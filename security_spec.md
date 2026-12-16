# Security Specification — NahwuHoot! Cloud Firestore

## 1. Data Invariants
1. **Default Deny**: Any path outside `/admins/{adminId}`, `/quizPacks/{packId}`, `/quizPacks/{packId}/questions/{questionId}`, `/liveRooms/{pin}`, and `/liveRooms/{pin}/players/{playerId}` is unconditionally denied.
2. **Verified Admin Gate**: Every administrative read/write (`quizPacks`, `questions`, `admins`, `liveRooms` mutations, and `players` scoring/deletion) requires `request.auth != null`, `request.auth.token.email_verified == true`, and verified admin membership (`sdalrasyid24@gmail.com` or `/admins/{uid}`).
3. **Strict Schema & Bounded Arrays**: Every document enforces exact `hasAll` + `hasOnly` keys, string `.size()` limits, bounded numeric ranges, and element-level validation on every array index.
4. **Master Gate for Live Rooms**:
   - `/liveRooms/{pin}` strictly requires a 6-digit PIN (`^[0-9]{6}$`). `list` is restricted to admins/host; students may only `get` by knowing the exact 6-digit PIN.
   - `/liveRooms/{pin}/players/{playerId}` enforces that the parent `/liveRooms/{pin}` exists.
   - Students may `create` their player doc ONLY when parent room `phase == 'LOBBY'` AND initial `score == 0`, `streak == 0`, `correctCount == 0`, `lastDelta == 0`, `isBot == false`, `answeredQIndex == -1`.
   - Students may `update` ONLY `['answeredQIndex', 'answerOption', 'answerWords', 'updatedAt']` ONLY when parent room `phase == 'QUESTION'`, `incoming().answeredQIndex == currentQIndex`, and `existing().answeredQIndex != incoming().answeredQIndex`.
   - Only `isAdmin()` can update scores/streaks or delete/kick players or transition room phase (`LOBBY -> QUESTION -> LEADERBOARD -> FINAL -> CLOSED`).
5. **Immutable Fields & Temporal Integrity**: `id`, `packId`, `pin`, `ownerId`, `hostUid`, and `createdAt` are immutable after creation; `createdAt` and `updatedAt` must equal `request.time`.

## 2. Dirty Dozen+ Adversarial Payloads
1. Unauthenticated question bank read (`/quizPacks/pack1/questions/q1`) -> `PERMISSION_DENIED`
2. Unverified admin email spoofing (`email_verified: false`) -> `PERMISSION_DENIED`
3. Self-assigned admin escalation (`/admins/student_uid`) -> `PERMISSION_DENIED`
4. Shadow field injection on create (`/quizPacks/pack1/questions/q1`) -> `PERMISSION_DENIED`
5. Shadow field injection on update (`/quizPacks/pack1/questions/q1`) -> `PERMISSION_DENIED`
6. Owner spoofing (`ownerId != request.auth.uid`) -> `PERMISSION_DENIED`
7. Immutable field tampering (`packId`/`ownerId` update) -> `PERMISSION_DENIED`
8. Client-spoofed timestamp (`createdAt != request.time`) -> `PERMISSION_DENIED`
9. ID poisoning / oversized path -> `PERMISSION_DENIED`
10. Orphaned question write (non-existent parent pack) -> `PERMISSION_DENIED`
11. Value & array poisoning (oversized question / invalid arrange words) -> `PERMISSION_DENIED`
12. Cross-collection catch-all access (`/secretNotes/doc1`) -> `PERMISSION_DENIED`
13. Student forging score on join (`/liveRooms/123456/players/p1` with `score: 9999`) -> `PERMISSION_DENIED`
14. Student tampering score during answer update (`affectedKeys` includes `score`) -> `PERMISSION_DENIED`
15. Student scraping all active rooms (`list /liveRooms`) -> `PERMISSION_DENIED`
16. Student hijacking or closing room (`update /liveRooms/123456`) -> `PERMISSION_DENIED`
