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

These replace the whole Storage rules editor (Storage > Rules). `get` is needed
because the app asks Storage for a file's link right after uploading it; without
it the upload succeeds but the app reports it as not allowed.

```
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {

    function admin() {
      return request.auth != null
        && request.auth.token.email in ['charlie@jadin-jones.com', 'review@jadin-jones.com'];
    }

    // Studio uploads: admins only.
    match /{folder}/{file} {
      allow create, update, get: if admin()
        && folder in ['challenge-videos', 'learn-more', 'session-thumbnails',
                      'session-videos', 'welcome-videos'];
    }

    // Chat videos: any signed-in member, video files up to 200 MB.
    match /chat-videos/{group}/{file} {
      allow create: if request.auth != null
        && request.resource.size < 200 * 1024 * 1024
        && request.resource.contentType.matches('video/.*');
      allow get: if request.auth != null;
    }
  }
}
```

Keep the admin list in step with `netlify/lib/admins.js`. Viewing a video uses
the file's download link, which carries its own token, so no read rule is needed
for playback.
