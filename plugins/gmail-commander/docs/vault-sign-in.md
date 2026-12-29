# A sign-in from the vault, never on the disk

**The limit first.** This keeps the sign-in of an account out of files. It does not stop another program of the same user: when the scope opens without a prompt, that program can ask the vault for it too. It also keeps no agent out that may run commands as this user. What it does end is a file that lies on the disk for good and that a search, a backup or a copied folder can pick up.

The vault meant here is the owner's own `vault` command at `~/.local/bin/vault`. Only that path is used, never another command of the name.

## Setting

In the standard `~/.claude/tools/gmail-routes.json`, on either route:

```json
{
  "my-work-account": {
    "route": "direct",
    "sign_in_from": "gmail-work",
    "address": "me@example.com"
  }
}
```

- `sign_in_from` names a scope of the vault. It should hold this one sign-in and nothing else.
- `address` is the mailbox that the sign-in must belong to. Both are needed; one alone, or one in a wrong form, refuses the file.
- Only the standard file can say this. In a file that `GMAIL_ROUTES_FILE` names it is refused, and such a file cannot switch it off.
- A [reader](./reader.md) of the account uses the same scope and needs nothing of its own.
- Older versions refuse a file with these words, for all its accounts, so update every program first.

The scope holds three values by fixed names: `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET` and `GMAIL_OAUTH_REFRESH_TOKEN`. Only these three are read. Anything else in the scope is never passed on, and variables of these names that a program was started with never stand in for a missing one.

## To begin

1. Make the scope: `vault new-scope gmail-work "Gmail sign-in of the work account"`.
2. Write the setting, and move an older sign-in file of the account away.
3. In a terminal, by a person: `GMAIL_OP_UUID=my-work-account GMAIL_OAUTH_CLIENT_FILE=<client JSON> gmail auth`. The client file is needed only the first time; remove it afterwards.

`gmail auth` opens Google's page and then hands the three values to `vault set --stdin --json <scope>` through a pipe. It never prints or saves them. Then it reads the scope again and signs in with what is stored, so the last line, `Authorized: ... is me@example.com`, is about the stored sign-in.

- When the stored sign-in works, `gmail auth` only proves it, and opens nothing. With a client given in the variables it always asks for a new consent.
- When it is missing or Google refuses it, the consent is asked for again, with the client in the scope.
- It stops **before** Google is opened when nobody is at a terminal (`GMAIL_ALLOW_BROWSER_CONSENT` does not change that), when the scope does not exist, when a sign-in file lies on the disk, when there is no client, and when Google cannot be reached to check the stored one.
- When storing fails it says so. Nothing was stored then, and the consent has to be repeated.
- When the consent was given for another mailbox, it names that address and stores nothing.

**Two more rights.** Beside the rights for Gmail, the consent asks for `openid` and `email`. With them, Google's answer to each sign-in names the address of the account. They give no further access to the mailbox. Without them the address could not be compared on Google's MCP connection, which never says which mailbox it is.

## What a run does

1. The vault is asked **once**, however many requests follow. A sign-in that failed is not tried again in that run.
2. The three values go from the vault to the program through a pipe. They are in no file, in no argument, and in the environment of no program but the short command that `vault run` starts to hand them over.
3. Google gives an access token for this run. It stays in memory and ends with the program.
4. The address in Google's answer is compared with the setting. A sign-in of another mailbox opens nothing.

**Nothing falls back.** Each of these ends the run with one sentence before any mail is asked for:

| Case                                                                                                                  | Exit |
| --------------------------------------------------------------------------------------------------------------------- | ---- |
| This computer has no vault command                                                                                    | 1    |
| A sign-in file of the account lies on the disk. The sentence names it. The program does not delete it, the owner does | 1    |
| The scope does not exist, lacks a value, or the vault fails                                                           | 1    |
| The vault was asked too often (its storm breaker). Do not try again; tell the owner                                   | 75   |
| Google refuses the sign-in: the owner runs `gmail auth` again                                                         | 1    |
| Google cannot be reached or has a fault. This says nothing about the sign-in                                          | 1    |
| The sign-in belongs to another address, or does not say to which                                                      | 1    |

## Which tier of the vault

- **A scope that opens without a prompt** suits programs that run while nobody is there. The limit at the top is its price. The vault also keeps a copy of such a scope in the login keychain, which other programs of the same user can read as well.
- **A scope that needs a touch or an approval** (crown-strict) works for a person at the Mac: one prompt for each run, never a loop. `gmail auth` can need up to three, because it reads, stores and proves. Do not use it for a program that runs by itself, and do not start one command after another for one: each is a run of its own.

Only computers with the vault can use such an account. A deployment elsewhere keeps its own way to sign in.

`gmail-accounts.ts` shows for such an account only the scope and the address from the setting, and does not ask the vault.

Code: `scripts/gmail-cli/lib/vault-sign-in.ts`, `authorizeVault` in `auth.ts`, `vaultOf` in `route.ts`. Tests: `scripts/vault-sign-in.test.ts`, with a made-up vault and a made-up Google.
