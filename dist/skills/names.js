/** a name reduced to lowercase words joined by dashes, so "Docx Helper" and "docx_helper" compare equal */
export const plainName = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
