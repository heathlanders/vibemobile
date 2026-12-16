# Set up your <Product> assistant in claude.ai

<!-- For the collaborator. Fill <placeholders> from docs/context/config.json. -->

One-time setup, about 10 minutes. After this, your Claude Project always knows <Product>'s
current prices, features and open questions. You don't need GitHub, and you never update
anything yourself: <owner> keeps the Doc current.

## What you need
- A claude.ai account (Pro or higher), signed in on a computer browser for setup.
- The Google account <owner> shared the Doc with. You'll get an email: **"<owner> shared a
  document with you: <doc_title>"**. Open it once to check you can see it.

## Step 1: Connect Google Drive (once)
1. In claude.ai, click your name (bottom left) → **Settings** → **Connectors**.
2. Find **Google Drive** → **Connect**. Sign in with the Google account that got the Doc.
3. Allow access when Google asks.

## Step 2: Create the Project
1. In the left sidebar click **Projects** → **+ New project** (or **Create project**).
2. Name: **<Product> sales**. Leave it **private** (Drive files only work in private Projects).
3. Click **Create project**.

## Step 3: Add the Doc
1. In the Project, find **Project knowledge** (right side) → **+** → **Google Drive**.
2. Search for **<doc_title>** and select it. Click **Add**.
   - Don't see **Google Drive** under **+**? Tell <owner>; don't upload a copy instead (a copy
     never updates).

## Step 4: Paste the instructions
1. In the Project, click **Instructions** (or **Set project instructions**).
2. Paste the text <owner> sent you. Click **Save**.

## Step 5: Check it works
Start a chat in the Project and ask: **"What's the as-of date of the context doc, and what's
the trial length?"** It should quote the Doc. If it says "being confirmed", that's correct: it
means <owner> is still fixing that fact.

## Using it
- Always start chats **inside this Project**, not in a normal chat.
- When it says "Not in the context doc", ask <owner>.
- When something is wrong or newly decided, ask Claude to "draft a ticket", then post it in
  <intake channel>. When <owner> fixes it, the Doc updates on its own; claude.ai refreshes it
  when you open the Project (sometimes a few hours later).
- Don't upload other <Product> files to this Project; old files carry old prices.
