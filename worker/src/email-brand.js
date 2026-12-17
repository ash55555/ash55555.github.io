// The logo band at the top of every email. Both the shared email look (brandEmail in index.js) and the
// review invite (reviews.js) use this one, so a new logo only ever has to change here.
// The picture has its dark background drawn in, so the pale letters stay readable in any email app.
const EMAIL_LOGO = 'https://ashtabletop.com/medie/email-logo.png';

export function brandHeader(label) {
  return `<tr><td bgcolor="#150d22" style="background-color:#150d22;padding:16px 28px;border-bottom:2px solid #6b46c1;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td valign="middle"><a href="https://ashtabletop.com" style="text-decoration:none;color:#ffffff;"><img src="${EMAIL_LOGO}" width="187" height="60" alt="Ash Tabletop" style="display:block;border:0;font-family:Poppins,'Segoe UI',Arial,sans-serif;font-size:19px;font-weight:700;color:#ffffff;"></a></td>
      ${label ? `<td valign="middle" align="right" style="font-family:'Segoe UI',Arial,sans-serif;font-size:13px;color:#ece4ff;">${label}</td>` : ''}
    </tr></table></td></tr>`;
}
