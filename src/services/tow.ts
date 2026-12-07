import { requestService } from "./requests";
import type { ServiceRequest } from "./apiTypes";

export const towService = {
  request: async (input: { vehicleId: string; problem: string; location?: { label?: string; lat?: number; lng?: number }; region?: string; providerId?: string }): Promise<ServiceRequest> =>
    (await requestService.create({ ...input, kind: "tow" })).request,
};
