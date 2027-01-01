/**
 * Asked to write a mail, the bot has one answer: READ_ONLY_MESSAGE (read-only.ts). Told so in its instructions alone, the
 * model still wrote a mail into the chat (2027-01-01). So the code gives the answer, in three steps (agent-router.ts):
 *   1. `asksToWrite`: a plain request in English never reaches the model.
 *   2. The model has a tool for every other request of that kind. Once it calls it, the code answers and the model stops.
 *   3. `looksWritten`: a mail in the answer of a model that has looked at no mail can only be its own, and is not shown. The
 *      same when it gives the fixed answer in its own words around it: then the fixed answer stands alone.
 * Left to the model: a request in other words or another language for which it does not call the tool, and a mail that it
 * writes after it has looked at mail. That is text in the chat; nothing here can put it into Gmail.
 */

const POLITE = "(?:(?:please|hi|hello|hey|ok|okay|now|then|and|just|kindly|(?:can|could|would|will) you|i(?: woul|')d like you to|i (?:want|need) you to|help me(?: to)?)[\\s,]+)*";
const WRITE = "(?:draft|write|compose|prepare|create|make|send|type)";
/** One mail, in the singular: `write a list of the mails from Ann` and `make a summary of the mail` ask for something else. */
const ONE_MAIL = "(?:(?:me|him|her|them|us)\\s+)?(?:an?|another|the|this|that|my|one)\\s+(?:(?!list|summary|overview|table|count|of)[\\w-]+,?\\s+){0,3}(?:e-?mail|mail|reply|answer|response|message|draft|letter)";
/** `a mail summary`, `a draft list` and `a draft overview` are no mails. */
const AND_NO_MORE = "(?=\\s*(?:$|[.,:;!?\"“]|(?:to|for|that|which|saying|says|telling|tells|asking|asks|about|back|with|and|in|thanking|inviting)\\b))";
const PLAIN = new RegExp(`^\\s*${POLITE}${WRITE}\\s+${ONE_MAIL}${AND_NO_MORE}`, "i");

/** Whether a question is a plain request for one mail to be written or sent. Questions about mail and drafts are none. */
export const asksToWrite = (question: string): boolean => PLAIN.test(question);

/** What the model gets as its tool for these requests. */
export const WRITING_TOOL = "writing_is_not_possible";
export const WRITING_TOOL_DESCRIPTION =
  "Call this, before any other tool and without writing text, when the user asks you to write, draft, compose, answer, forward, change or send a mail, in any language, also as an example or as plain text in this chat. " +
  "Do not call it for questions about mail or drafts that exist, such as which drafts there are, what a draft says, or what somebody wrote: these are questions, and you answer them with the other tools.";

const LINE = "^[\\s>*_`#-]*";
const COLON = "[*_`]*\\s*[:：]";
const SUBJECT = new RegExp(`${LINE}(?:subject|betreff|objet|asunto|主题|主旨|主題|件名)${COLON}[*_\`]*\\s*\\S`, "im");
const GREETING = /^[\s>*_`#-]*(?:dear|hi|hello|hey)\b[^\n.?]{0,60},?\s*$/im;
const CLOSING = /^[\s>*_`#-]*(?:(?:best|kind|warm)(?: regards| wishes)?|regards|sincerely|yours|cheers|thanks|thank you)\s*[,.!]?\s*$/im;

/** Whether a text holds a mail as one writes it: a subject line, or a greeting and a closing on lines of their own. */
export const looksWritten = (text: string): boolean => SUBJECT.test(text) || (GREETING.test(text) && CLOSING.test(text));
