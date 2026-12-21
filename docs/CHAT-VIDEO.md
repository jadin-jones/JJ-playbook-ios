# Chat videos

Members can attach a video (phone or computer) to a group chat message. The
file goes to Firebase Storage under `chat-videos/<group code>/`, and the
message carries only its link (`videoUrl`). The chat plays it in place with the
browser's own player (tap play, no new tab).

- Limit: 200 MB per video (`CHAT_VIDEO_MAX` in `public/index.html`).
- Group chat only. Direct messages do not take videos.
- The app only plays links from this project's own Storage (`chatVid()`).
- Deleting a message removes the message. The file stays in Storage; clear old
  ones from the Storage console, or add a lifecycle rule on `chat-videos/`.

## Storage rules (set in the Firebase console, not deployed from this repo)

Add this inside `service firebase.storage { match /b/{bucket}/o { ... } }`
next to the rules that already cover the Studio uploads:

```
match /chat-videos/{group}/{file} {
  allow create: if request.auth != null
    && request.resource.size < 200 * 1024 * 1024
    && request.resource.contentType.matches('video/.*');
}
```

Reads use the file's download link, which carries its own token, so no read
rule is needed.
