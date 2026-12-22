/** A web address typed into a seller's message. Buyers only get Eki's own link, so a message can't lead to another payment page. */
export const LINK_IN_TEXT = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|co|net|org|app|me|io|ly|link|shop|store|uk|ng|gh)\b/i;
