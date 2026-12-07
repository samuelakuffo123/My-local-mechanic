import { requestService } from "./requests";
import type { ServiceRequest } from "./apiTypes";

// The requested appointment time is stored separately so providers can see it
// without having to parse the customer's free-text notes.
export interface BookingService {
  list(): Promise<ServiceRequest[]>;
  create(input: { vehicleId: string; providerId?: string; service: string; problem: string; scheduledAt: string; region?: string }): Promise<ServiceRequest>;
}

export const bookingService: BookingService = {
  list: async () => (await requestService.list()).filter((item) => item.kind === "booking"),
  create: async (input) =>
    (await requestService.create({
      vehicleId: input.vehicleId,
      providerId: input.providerId,
      kind: "booking",
      problem: input.problem,
      scheduledAt: input.scheduledAt,
      region: input.region,
    })).request,
};
