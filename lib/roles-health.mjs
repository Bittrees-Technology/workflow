export function rolesHealthResult(response, data) {
 if(!response.ok||data?.ok!==true)return {healthy:false,note:'Roles did not confirm availability.'};
 if(data.operations?.status!=='healthy')return {healthy:false,note:'Roles is reachable, but operations are degraded or unverified. Review Roles feed freshness, policy expiry and refresh status.'};
 return {healthy:true,note:'Roles confirmed availability, current feeds, scheduled refresh and policy validity. Source execution permissions must still be checked.'};
}
