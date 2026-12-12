import {z} from 'zod';

const scopeId=z.string().trim().min(1,'Enter the ID from the Mac app.').max(128);
export const deviceFields=z.object({
 label:z.string().trim().min(1,'Enter a device name.').max(100),
 principal:z.string().trim().regex(/^agent:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,'Use agent: followed by a lowercase UUID.'),
 tenant:scopeId,workspace:scopeId
});
export const deviceGrant=deviceFields.extend({
 id:z.uuidv4(),workflowId:z.string().min(1).max(128),expiresAt:z.iso.datetime().nullable(),confirmed:z.literal(true)
}).strict();
