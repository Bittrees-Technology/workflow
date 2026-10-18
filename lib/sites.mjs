export const sites=['roles','gov','research','capital','crm','autonote','news','insights','mercado','mcp','ai','tld','mail','wallet','chat','bounties','index'];
export const siteUrl=site=>`https://${site}.bittrees.org`;

export const validProjectId=value=>typeof value==='string'&&/^[a-z][a-z0-9-]{0,62}$/.test(value);
