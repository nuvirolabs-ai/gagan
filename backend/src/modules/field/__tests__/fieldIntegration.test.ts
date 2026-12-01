import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../../app";
import { prisma } from "../../../lib/prisma";
import { lazyIdentitySessionService } from "../../../modules/identity/sessionRuntime";
import { getObjectStorage } from "../../../platform/storage/storageRuntime";
import { RouteService } from "../routeService";
import { dateColumn } from "../../founder/period";

const run = randomUUID();
const digits = run.replace(/\D/g, "").slice(0, 8).padEnd(8, "1");
// Real UUIDs: the field API validates identifiers as UUIDs, exactly as the
// production `@default(uuid())` columns produce them.
const ids = {
  tier: randomUUID(),
  repA: randomUUID(),
  repB: randomUUID(),
  retailerA: randomUUID(),
  retailerB: randomUUID(),
  staffA: randomUUID(),
  staffB: randomUUID(),
  manager: randomUUID(),
  managerAdmin: randomUUID(),
  product: randomUUID(),
  variant: randomUUID(),
};

let tokenA = "";
let tokenB = "";
let managerToken = "";
let retailerTokenA = "";
let retailerTokenB = "";
const app = createApp();
const coordinates = { latitude: 18.52, longitude: 73.85, accuracyMeters: 12 };

beforeAll(async () => {
  await prisma.tier.create({ data: { id: ids.tier, name: `Field tier ${run}` } });
  await prisma.salesRep.createMany({
    data: [
      { id: ids.repA, name: "Field Rep A", phone: `81${digits}` },
      { id: ids.repB, name: "Field Rep B", phone: `82${digits}` },
    ],
  });
  await prisma.retailer.createMany({
    data: [
      {
        id: ids.retailerA,
        name: "Field Store A",
        phone: `83${digits}`,
        shopAddress: "A",
        tierId: ids.tier,
        salesRepId: ids.repA,
        creditLimit: 500_000,
      },
      {
        id: ids.retailerB,
        name: "Field Store B",
        phone: `84${digits}`,
        shopAddress: "B",
        tierId: ids.tier,
        salesRepId: ids.repB,
        creditLimit: 500_000,
      },
    ],
  });
  await prisma.creditProfile.create({
    data: {
      retailerId: ids.retailerA,
      rating: "N",
      billingPattern: "unknown",
      kycVerifiedAt: new Date(),
    },
  });
  await prisma.creditProfile.create({
    data: {
      retailerId: ids.retailerB,
      rating: "N",
      billingPattern: "unknown",
      kycVerifiedAt: new Date(),
    },
  });
  await prisma.product.create({
    data: {
      id: ids.product,
      name: `Visit flow product ${run}`,
      category: "test",
      sapMaterialId: `FIELD-${run}`,
    },
  });
  await prisma.variant.create({
    data: {
      id: ids.variant,
      productId: ids.product,
      unitSize: "1",
      unit: "case",
      unitsPerCase: 1,
      unitWeightKg: 1,
    },
  });
  await prisma.priceList.create({
    data: { tierId: ids.tier, productId: ids.product, variantId: ids.variant, price: 10_000 },
  });
  await prisma.inventorySnapshot.create({
    data: {
      productId: ids.product,
      variantId: ids.variant,
      sapMaterialId: `FIELD-${run}`,
      warehouseCode: "WH-001",
      onHand: 100,
      available: 100,
      syncedAt: new Date(),
      status: "available",
    },
  });
  const salespersonRole = await prisma.role.findUniqueOrThrow({ where: { name: "salesperson" } });
  const managerRole = await prisma.role.findUniqueOrThrow({ where: { name: "field_manager" } });
  await prisma.adminUser.create({
    data: {
      id: ids.managerAdmin,
      email: `field-m-${run}@test.invalid`,
      name: "Field Manager",
      passwordHash: "test-only",
    },
  });
  await prisma.staffUser.create({
    data: {
      id: ids.staffA,
      name: "Field Staff A",
      phone: `81${digits}`,
      email: `field-a-${run}@test.invalid`,
      salesRepId: ids.repA,
      roles: { create: { roleId: salespersonRole.id } },
    },
  });
  await prisma.staffUser.create({
    data: {
      id: ids.staffB,
      name: "Field Staff B",
      phone: `82${digits}`,
      email: `field-b-${run}@test.invalid`,
      salesRepId: ids.repB,
      roles: { create: { roleId: salespersonRole.id } },
    },
  });
  await prisma.staffUser.create({
    data: {
      id: ids.manager,
      name: "Field Manager",
      phone: `87${digits}`,
      email: `field-m-${run}@test.invalid`,
      adminUserId: ids.managerAdmin,
      roles: { create: { roleId: managerRole.id } },
    },
  });
  await prisma.staffUser.updateMany({
    where: { id: { in: [ids.staffA, ids.staffB] } },
    data: { managerId: ids.manager },
  });

  const [sessionA, sessionB, managerSession, retailerSessionA, retailerSessionB] = await Promise.all([
    lazyIdentitySessionService.createSession({ realm: "staff", subjectId: ids.staffA, deviceName: "test" }),
    lazyIdentitySessionService.createSession({ realm: "staff", subjectId: ids.staffB, deviceName: "test" }),
    lazyIdentitySessionService.createSession({ realm: "admin", subjectId: ids.manager, deviceName: "test" }),
    lazyIdentitySessionService.createSession({ realm: "retailer", subjectId: ids.retailerA, deviceName: "test" }),
    lazyIdentitySessionService.createSession({ realm: "retailer", subjectId: ids.retailerB, deviceName: "test" }),
  ]);
  tokenA = sessionA.accessToken;
  tokenB = sessionB.accessToken;
  managerToken = managerSession.accessToken;
  retailerTokenA = retailerSessionA.accessToken;
  retailerTokenB = retailerSessionB.accessToken;
});

afterAll(async () => {
  const staffIds = [ids.staffA, ids.staffB, ids.manager];
  const taskEvidence = await prisma.fieldTaskEvidence.findMany({
    where: { salespersonId: { in: staffIds } },
    select: { objectKey: true },
  });
  await Promise.all(taskEvidence.map(({ objectKey }) => getObjectStorage().delete(objectKey)));
  await prisma.fieldTaskEvidence.deleteMany({ where: { salespersonId: { in: staffIds } } });
  const serviceIssueIds = (
    await prisma.serviceIssue.findMany({
      where: { raisedByStaffId: { in: staffIds } },
      select: { id: true },
    })
  ).map(({ id }) => id);
  const orders = await prisma.order.findMany({
    where: { retailerId: { in: [ids.retailerA, ids.retailerB] } },
    select: { id: true },
  });
  const orderIds = orders.map(({ id }) => id);
  await prisma.deviceSession.deleteMany({ where: { subjectId: { in: [...staffIds, ids.retailerA, ids.retailerB] } } });
  await prisma.sapOutbox.deleteMany({ where: { referenceId: { in: orderIds } } });
  await prisma.commercialStatusEvent.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.dispatchAuthorization.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.approvalDecision.deleteMany({ where: { approvalRequest: { orderId: { in: orderIds } } } });
  await prisma.approvalEscalation.deleteMany({ where: { approvalRequest: { orderId: { in: orderIds } } } });
  await prisma.approvalDispute.deleteMany({ where: { approvalRequest: { orderId: { in: orderIds } } } });
  await prisma.approvalRequest.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.creditDecisionComparison.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.creditAssessment.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
  await prisma.creditProfile.deleteMany({ where: { retailerId: { in: [ids.retailerA, ids.retailerB] } } });
  await prisma.priceList.deleteMany({ where: { variantId: ids.variant } });
  await prisma.inventorySnapshot.deleteMany({ where: { productId: ids.product } });
  await prisma.variant.delete({ where: { id: ids.variant } });
  await prisma.product.delete({ where: { id: ids.product } });
  await prisma.locationPing.deleteMany({ where: { salespersonId: { in: staffIds } } });
  await prisma.auditEvent.deleteMany({
    where: { subjectType: "service_issue", subjectId: { in: serviceIssueIds } },
  });
  await prisma.customerActivity.deleteMany({ where: { salespersonId: { in: staffIds } } });
  await prisma.serviceIssue.deleteMany({ where: { raisedByStaffId: { in: staffIds } } });
  await prisma.fieldExpense.deleteMany({ where: { salespersonId: { in: staffIds } } });
  await prisma.fieldTask.deleteMany({ where: { assignedToStaffId: { in: staffIds } } });
  await prisma.salesVisit.deleteMany({ where: { salespersonId: { in: staffIds } } });
  await prisma.routePlanStop.deleteMany({
    where: { routePlan: { salespersonId: { in: staffIds } } },
  });
  await prisma.routePlan.deleteMany({ where: { salespersonId: { in: staffIds } } });
  await prisma.beatTemplateStop.deleteMany({ where: { beatTemplate: { salespersonId: { in: staffIds } } } });
  await prisma.beatTemplate.deleteMany({ where: { salespersonId: { in: staffIds } } });
  await prisma.auditEvent.deleteMany({ where: { actorStaffId: { in: staffIds }, subjectType: { in: ["beat_template", "route_plan"] } } });
  await prisma.leaveRequest.deleteMany({ where: { salespersonId: { in: staffIds } } });
  await prisma.workdaySession.deleteMany({ where: { salespersonId: { in: staffIds } } });
  await prisma.salesTarget.deleteMany({ where: { salespersonId: { in: staffIds } } });
  await prisma.staffUser.updateMany({ where: { id: { in: staffIds } }, data: { managerId: null } });
  await prisma.staffUser.deleteMany({ where: { id: { in: staffIds } } });
  await prisma.adminUser.delete({ where: { id: ids.managerAdmin } });
  await prisma.retailerLocation.deleteMany({
    where: { retailerId: { in: [ids.retailerA, ids.retailerB] } },
  });
  await prisma.retailer.deleteMany({ where: { id: { in: [ids.retailerA, ids.retailerB] } } });
  await prisma.salesRep.deleteMany({ where: { id: { in: [ids.repA, ids.repB] } } });
  await prisma.tier.delete({ where: { id: ids.tier } });
  await prisma.$disconnect();
});

describe("manual reusable beats", () => {
  it("saves scoped leader and self templates, applies only an empty date, and protects other reps", async () => {
    const leader = await request(app).post("/admin/field/beat-templates")
      .set("Authorization", `Bearer ${managerToken}`)
      .send({ salespersonId: ids.staffA, name: "North", stops: [{ retailerId: ids.retailerA, purpose: "service" }] })
      .expect(201);
    const beatId = leader.body.template.id;
    await request(app).put(`/admin/field/beat-templates/${beatId}`)
      .set("Authorization", `Bearer ${managerToken}`)
      .send({ salespersonId: ids.staffA, name: "North updated", stops: [{ retailerId: ids.retailerA, purpose: "service" }] })
      .expect(200);
    const managerList = await request(app).get(`/admin/field/beat-templates?salespersonId=${ids.staffA}`)
      .set("Authorization", `Bearer ${managerToken}`).expect(200);
    expect(managerList.body.templates.map((beat: any) => beat.id)).toContain(beatId);

    const own = await request(app).post("/rep/field/beat-templates")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ name: "My beat", stops: [{ retailerId: ids.retailerA }] }).expect(201);
    await request(app).put(`/rep/field/beat-templates/${own.body.template.id}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ name: "My updated beat", stops: [{ retailerId: ids.retailerA }] }).expect(200);
    const ownList = await request(app).get("/rep/field/beat-templates")
      .set("Authorization", `Bearer ${tokenA}`).expect(200);
    expect(ownList.body.templates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: own.body.template.id, name: "My updated beat" }),
    ]));
    expect(ownList.body.templates.some((beat: any) => beat.id === beatId)).toBe(false);
    await request(app).put(`/rep/field/beat-templates/${beatId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ name: "Changed leader beat", stops: [{ retailerId: ids.retailerA }] }).expect(404);
    await request(app).put(`/rep/field/beat-templates/${own.body.template.id}`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ name: "Changed another beat", stops: [{ retailerId: ids.retailerB }] }).expect(404);
    await request(app).post("/rep/field/beat-templates")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ name: "Wrong store", stops: [{ retailerId: ids.retailerB }] }).expect(422);

    const planDate = "2026-11-14";
    const applied = await request(app).post(`/admin/field/beat-templates/${beatId}/apply`)
      .set("Authorization", `Bearer ${managerToken}`)
      .send({ salespersonId: ids.staffA, planDate }).expect(201);
    expect(applied.body.plan.status).toBe("draft");
    await request(app).post(`/admin/field/beat-templates/${beatId}/apply`)
      .set("Authorization", `Bearer ${managerToken}`)
      .send({ salespersonId: ids.staffA, planDate }).expect(409);
    const route = await request(app).get(`/rep/field/route?date=${planDate}`)
      .set("Authorization", `Bearer ${tokenA}`).expect(200);
    expect(route.body.route).toBeNull();
    const history = await request(app).get(`/rep/field/route/history?from=${planDate}&to=${planDate}`)
      .set("Authorization", `Bearer ${tokenA}`).expect(200);
    expect(history.body.plans).toEqual([]);
    const draftStop = await prisma.routePlanStop.findFirstOrThrow({ where: { routePlanId: applied.body.plan.id } });
    const skippedDraft = await request(app).post(`/rep/field/route/stops/${draftStop.id}/skip`)
      .set("Authorization", `Bearer ${tokenA}`).send({ reason: "Not visited" }).expect(409);
    expect(skippedDraft.body.error).toBe("route_not_published");
    const stillPending = await prisma.routePlanStop.findUniqueOrThrow({ where: { id: draftStop.id } });
    expect(stillPending.status).toBe("pending");
    await expect(new RouteService(prisma).applyBeatTemplate({
      templateId: own.body.template.id, salespersonId: ids.staffA,
      actorStaffId: ids.staffA, planDate: new Date("2026-11-15"), scopeStaffIds: [ids.staffA],
    })).rejects.toMatchObject({ code: "route_self_approval_forbidden", status: 403 });
    await expect(new RouteService(prisma).publishPlan({
      planId: applied.body.plan.id, actorStaffId: ids.staffA, scopeStaffIds: [ids.staffA],
    })).rejects.toMatchObject({ code: "route_self_approval_forbidden", status: 403 });

    await request(app).post(`/admin/field/routes/${applied.body.plan.id}/publish`)
      .set("Authorization", `Bearer ${managerToken}`).expect(200);
    const activeRoute = await request(app).get(`/rep/field/route?date=${planDate}`)
      .set("Authorization", `Bearer ${tokenA}`).expect(200);
    expect(activeRoute.body.route).toMatchObject({ status: "published", name: "North updated", stops: [
      expect.objectContaining({ purpose: "service", retailer: expect.objectContaining({ id: ids.retailerA }) }),
    ] });
    await prisma.routePlan.update({
      where: { id: applied.body.plan.id }, data: { status: "completed", completedAt: new Date() },
    });
    const completedRoute = await request(app).get(`/rep/field/route?date=${planDate}`)
      .set("Authorization", `Bearer ${tokenA}`).expect(200);
    expect(completedRoute.body.route).toMatchObject({ id: applied.body.plan.id, status: "completed" });
    const completedHistory = await request(app).get(`/rep/field/route/history?from=${planDate}&to=${planDate}`)
      .set("Authorization", `Bearer ${tokenA}`).expect(200);
    expect(completedHistory.body.plans).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: applied.body.plan.id, status: "completed" }),
    ]));
  });
});

describe("the workday governs movement tracking", () => {
  it("refuses pings before the day is started", async () => {
    const response = await request(app)
      .post("/rep/field/tracking/pings")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        pings: [
          {
            clientReference: `off-duty-${run}`,
            recordedAt: new Date().toISOString(),
            ...coordinates,
          },
        ],
      });
    expect(response.status).toBe(409);
    expect(response.body.error).toBe("workday_not_open");
    expect(await prisma.locationPing.count({ where: { salespersonId: ids.staffA } })).toBe(0);
  });

  it("tells the salesperson they are off duty before they clock in", async () => {
    const response = await request(app)
      .get("/rep/field/tracking/state")
      .set("Authorization", `Bearer ${tokenA}`);
    expect(response.body).toMatchObject({ tracking: false, reason: "off_duty" });
    expect(response.body.message).toBeTruthy();
  });

  it("accepts pings once the day is open, and only once each", async () => {
    await request(app)
      .post("/rep/field/attendance/start")
      .set("Authorization", `Bearer ${tokenA}`)
      .send(coordinates)
      .expect(201);

    const state = await request(app)
      .get("/rep/field/tracking/state")
      .set("Authorization", `Bearer ${tokenA}`);
    expect(state.body).toMatchObject({ tracking: true, reason: "tracking_active" });

    const batch = {
      pings: [
        {
          clientReference: `on-duty-${run}`,
          recordedAt: new Date().toISOString(),
          ...coordinates,
        },
      ],
    };
    const first = await request(app)
      .post("/rep/field/tracking/pings")
      .set("Authorization", `Bearer ${tokenA}`)
      .send(batch);
    expect(first.body).toMatchObject({ accepted: 1, duplicates: 0 });

    const replay = await request(app)
      .post("/rep/field/tracking/pings")
      .set("Authorization", `Bearer ${tokenA}`)
      .send(batch);
    expect(replay.body).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(await prisma.locationPing.count({ where: { salespersonId: ids.staffA } })).toBe(1);
  });

  it("refuses a second open day and then closes the first", async () => {
    await request(app)
      .post("/rep/field/attendance/start")
      .set("Authorization", `Bearer ${tokenA}`)
      .send(coordinates)
      .expect(409);

    const end = await request(app)
      .post("/rep/field/attendance/end")
      .set("Authorization", `Bearer ${tokenA}`)
      .send(coordinates);
    expect(end.status).toBe(200);
    expect(end.body.session.status).toBe("closed");
    expect(end.body.session.workedMinutes).toBeGreaterThanOrEqual(0);
  });

  it("stops tracking again the moment the day is closed", async () => {
    const response = await request(app)
      .post("/rep/field/tracking/pings")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        pings: [
          {
            clientReference: `after-hours-${run}`,
            recordedAt: new Date().toISOString(),
            ...coordinates,
          },
        ],
      });
    expect(response.status).toBe(409);
    expect(await prisma.locationPing.count({ where: { salespersonId: ids.staffA } })).toBe(1);
  });
});

describe("field data stays inside the salesperson's own assignment", () => {
  it("refuses activity against another salesperson's store", async () => {
    const response = await request(app)
      .post("/rep/field/activities")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ retailerId: ids.retailerB, type: "stock_check" });
    expect(response.status).toBe(404);
    expect(await prisma.customerActivity.count({ where: { retailerId: ids.retailerB } })).toBe(0);
  });

  it("refuses a service issue against another salesperson's store", async () => {
    const response = await request(app)
      .post("/rep/field/issues")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ retailerId: ids.retailerB, type: "damaged_product", description: "Crushed cartons" });
    expect(response.status).toBe(404);
  });

  it("shows each salesperson only their own customer map", async () => {
    const [mapA, mapB] = await Promise.all([
      request(app).get("/rep/field/customers/map").set("Authorization", `Bearer ${tokenA}`),
      request(app).get("/rep/field/customers/map").set("Authorization", `Bearer ${tokenB}`),
    ]);
    expect(mapA.body.customers.map((c: any) => c.id)).toContain(ids.retailerA);
    expect(mapA.body.customers.map((c: any) => c.id)).not.toContain(ids.retailerB);
    expect(mapB.body.customers.map((c: any) => c.id)).toContain(ids.retailerB);
  });

  it("refuses the back-office field routes to a salesperson token", async () => {
    for (const path of [
      "/admin/field/attendance",
      "/admin/field/leave",
      "/admin/field/routes",
      "/admin/field/expenses",
      "/admin/field/issues",
    ]) {
      const response = await request(app).get(path).set("Authorization", `Bearer ${tokenA}`);
      // A staff (rep-realm) token is not an admin session at all.
      expect([401, 403]).toContain(response.status);
    }
  });
});

describe("customer activity and issues reach the customer timeline", () => {
  it("records a structured activity once, even when the offline write is replayed", async () => {
    const body = {
      retailerId: ids.retailerA,
      type: "competitor_observation",
      notes: "Rival ran a 10% board",
      clientReference: `activity-${run}`,
    };
    const first = await request(app)
      .post("/rep/field/activities")
      .set("Authorization", `Bearer ${tokenA}`)
      .send(body);
    expect(first.status).toBe(201);

    const replay = await request(app)
      .post("/rep/field/activities")
      .set("Authorization", `Bearer ${tokenA}`)
      .send(body);
    expect(replay.status).toBe(200);
    expect(replay.body.idempotent).toBe(true);
    expect(replay.body.activity.id).toBe(first.body.activity.id);

    expect(
      await prisma.customerActivity.count({
        where: { retailerId: ids.retailerA, type: "competitor_observation" },
      })
    ).toBe(1);
  });

  it("raising an issue also writes the matching activity", async () => {
    const response = await request(app)
      .post("/rep/field/issues")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        retailerId: ids.retailerA,
        type: "delivery_issue",
        description: "Short by two cases",
        priority: "high",
      });
    expect(response.status).toBe(201);

    const activities = await prisma.customerActivity.findMany({
      where: { retailerId: ids.retailerA, type: "complaint_raised" },
    });
    expect(activities).toHaveLength(1);
    expect(activities[0].serviceIssueId).toBe(response.body.issue.id);
  });

  it("lets the assigned reporter resolve or withdraw without granting another rep access", async () => {
    const raised = await request(app).post("/rep/field/issues")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ retailerId: ids.retailerA, type: "damaged_product", description: "Damaged carton" }).expect(201);
    const path = `/rep/field/issues/${raised.body.issue.id}/action`;
    await request(app).post(path).set("Authorization", `Bearer ${tokenB}`)
      .send({ action: "resolve", resolutionNote: "Replacement checked" }).expect(404);
    await request(app).post(path).set("Authorization", `Bearer ${tokenA}`)
      .send({ action: "resolve" }).expect(400);
    await request(app).post(path).set("Authorization", `Bearer ${tokenA}`)
      .send({ action: "resolve", resolutionNote: "Replacement checked" }).expect(200);
    await request(app).post(path).set("Authorization", `Bearer ${tokenA}`)
      .send({ action: "withdraw" }).expect(409);
    expect(await prisma.serviceIssue.findUniqueOrThrow({ where: { id: raised.body.issue.id } }))
      .toMatchObject({ status: "resolved", resolutionNote: "Replacement checked" });

    const toWithdraw = await request(app).post("/rep/field/issues")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ retailerId: ids.retailerA, type: "other", description: "Submitted in error" }).expect(201);
    await request(app).post(`/rep/field/issues/${toWithdraw.body.issue.id}/action`)
      .set("Authorization", `Bearer ${tokenA}`).send({ action: "withdraw" }).expect(200);
    expect((await prisma.serviceIssue.findUniqueOrThrow({ where: { id: toWithdraw.body.issue.id } })).status).toBe("withdrawn");
  });

  it("keeps a resolved service request synchronized in Rep and Retailer read APIs", async () => {
    const created = await request(app)
      .post("/rep/field/issues")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        retailerId: ids.retailerA,
        type: "service_request",
        description: "Please check the damaged shelf display",
      })
      .expect(201);
    const issueId = created.body.issue.id;
    expect(created.body.issue.status).toBe("open");

    const retailerOpen = await request(app)
      .get("/service-requests")
      .set("Authorization", `Bearer ${retailerTokenA}`)
      .expect(200);
    const repOpen = await request(app)
      .get(`/rep/field/issues?retailerId=${ids.retailerA}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200);
    expect(retailerOpen.body.requests).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: issueId, status: "open" })])
    );
    expect(repOpen.body.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: issueId, status: "open" })])
    );

    const [otherRetailer, otherRep, otherRepAdmin, otherRetailerWithdrawal] = await Promise.all([
      request(app).get("/service-requests").set("Authorization", `Bearer ${retailerTokenB}`).expect(200),
      request(app).get(`/rep/field/issues?retailerId=${ids.retailerA}`).set("Authorization", `Bearer ${tokenB}`).expect(200),
      request(app).post(`/admin/field/issues/${issueId}/status`).set("Authorization", `Bearer ${tokenB}`).send({ status: "resolved", resolutionNote: "Not authorized" }),
      request(app).post(`/service-requests/${issueId}/withdraw`).set("Authorization", `Bearer ${retailerTokenB}`),
    ]);
    expect(otherRetailer.body.requests.map((issue: { id: string }) => issue.id)).not.toContain(issueId);
    expect(otherRep.body.issues.map((issue: { id: string }) => issue.id)).not.toContain(issueId);
    expect([401, 403]).toContain(otherRepAdmin.status);
    expect(otherRetailerWithdrawal.status).toBe(404);
    expect((await prisma.serviceIssue.findUniqueOrThrow({ where: { id: issueId } })).status).toBe("open");

    await request(app)
      .post(`/admin/field/issues/${issueId}/status`)
      .set("Authorization", `Bearer ${managerToken}`)
      .send({ status: "in_progress" })
      .expect(200);

    const [retailerInProgress, repInProgress] = await Promise.all([
      request(app).get("/service-requests").set("Authorization", `Bearer ${retailerTokenA}`).expect(200),
      request(app).get(`/rep/field/issues?retailerId=${ids.retailerA}`).set("Authorization", `Bearer ${tokenA}`).expect(200),
    ]);
    expect(retailerInProgress.body.requests).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: issueId, status: "in_progress" })])
    );
    expect(repInProgress.body.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: issueId, status: "in_progress" })])
    );

    await request(app)
      .post(`/admin/field/issues/${issueId}/status`)
      .set("Authorization", `Bearer ${managerToken}`)
      .send({ status: "resolved", resolutionNote: "Shelf display checked and corrected" })
      .expect(200);

    const [retailerResolved, repResolved, storedIssue] = await Promise.all([
      request(app).get("/service-requests").set("Authorization", `Bearer ${retailerTokenA}`).expect(200),
      request(app).get(`/rep/field/issues?retailerId=${ids.retailerA}`).set("Authorization", `Bearer ${tokenA}`).expect(200),
      prisma.serviceIssue.findUniqueOrThrow({ where: { id: issueId } }),
    ]);
    expect(retailerResolved.body.requests).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: issueId, status: "resolved" })])
    );
    expect(repResolved.body.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: issueId, status: "resolved" })])
    );
    expect(storedIssue).toMatchObject({ status: "resolved", resolutionNote: "Shelf display checked and corrected" });
  });
});

describe("self-started in-store execution", () => {
  it("creates one assigned task, reuses it on retry, and denies another salesperson", async () => {
    const path = `/rep/field/retailers/${ids.retailerA}/execution`;
    await request(app).post(path).set("Authorization", `Bearer ${tokenB}`).expect(404);
    const first = await request(app).post(path).set("Authorization", `Bearer ${tokenA}`).expect(200);
    const retry = await request(app).post(path).set("Authorization", `Bearer ${tokenA}`).expect(200);
    expect(retry.body.task.id).toBe(first.body.task.id);
    expect(first.body.task).toMatchObject({
      assignedToStaffId: ids.staffA,
      createdByStaffId: ids.staffA,
      retailerId: ids.retailerA,
      title: "In-store execution",
      status: "in_progress",
    });
    const listed = await request(app).get(`/rep/field/tasks?retailerId=${ids.retailerA}`)
      .set("Authorization", `Bearer ${tokenA}`).expect(200);
    expect(listed.body.tasks.map((task: { id: string }) => task.id)).toContain(first.body.task.id);
    expect((await request(app).get(`/rep/field/tasks?retailerId=${ids.retailerA}`)
      .set("Authorization", `Bearer ${tokenB}`).expect(200)).body.tasks).toEqual([]);
  });
});

describe("task activity photo evidence", () => {
  it("stores private evidence against the assigned task, retailer and salesperson", async () => {
    const task = await prisma.fieldTask.create({
      data: {
        assignedToStaffId: ids.staffA,
        createdByStaffId: ids.manager,
        retailerId: ids.retailerA,
        title: `Shelf display ${run}`,
      },
    });
    const photoBytes = Buffer.from(`private photo ${run}`);
    const upload = await request(app)
      .post(`/rep/field/tasks/${task.id}/evidence`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        contentType: "image/jpeg",
        bodyBase64: photoBytes.toString("base64"),
        latitude: coordinates.latitude,
        longitude: coordinates.longitude,
        accuracyMeters: coordinates.accuracyMeters,
      })
      .expect(201);

    expect(upload.body.evidence).toMatchObject({
      taskId: task.id,
      retailerId: ids.retailerA,
      salespersonId: ids.staffA,
      contentType: "image/jpeg",
      latitude: coordinates.latitude,
      longitude: coordinates.longitude,
      accuracyMeters: coordinates.accuracyMeters,
      signedUrl: expect.stringMatching(/^local-storage:\/\//),
    });
    expect(upload.body.evidence).not.toHaveProperty("objectKey");
    expect(upload.body.evidence.createdAt).toBeTruthy();
    const storedEvidence = await prisma.fieldTaskEvidence.findUniqueOrThrow({ where: { id: upload.body.evidence.id } });
    expect(await getObjectStorage().read(storedEvidence.objectKey)).toEqual(photoBytes);

    const uploadWithoutLocation = () => request(app)
      .post(`/rep/field/tasks/${task.id}/evidence`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        contentType: "image/jpeg",
        bodyBase64: Buffer.alloc(128 * 1024, 7).toString("base64"),
      })
      .expect(201);
    const [withoutLocation, retry] = await Promise.all([uploadWithoutLocation(), uploadWithoutLocation()]);
    expect(withoutLocation.body.evidence.sizeBytes).toBe(128 * 1024);
    expect(retry.body.evidence.id).toBe(withoutLocation.body.evidence.id);
    expect(await prisma.fieldTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: "open" });

    await request(app)
      .get(`/rep/field/tasks/${task.id}/evidence`)
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200)
      .expect(({ body }) => {
        expect(body.evidence).toHaveLength(2);
        const withLocation = body.evidence.find((item: any) => item.id === upload.body.evidence.id);
        const noLocation = body.evidence.find((item: any) => item.id === withoutLocation.body.evidence.id);
        expect(withLocation).toMatchObject({
          id: upload.body.evidence.id,
          taskId: task.id,
          retailerId: ids.retailerA,
          salespersonId: ids.staffA,
          latitude: coordinates.latitude,
          longitude: coordinates.longitude,
        });
        expect(noLocation).toMatchObject({ latitude: null, longitude: null, accuracyMeters: null });
        expect(withLocation).not.toHaveProperty("objectKey");
      });

    const repHistory = await request(app)
      .get(`/rep/field/retailers/${ids.retailerA}/marketing-history`)
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200);
    expect(repHistory.body.executions).toHaveLength(1);
    expect(repHistory.body.executions[0]).toMatchObject({
      task: { id: task.id, title: task.title },
      salesperson: { id: ids.staffA, name: "Field Staff A" },
      evidence: expect.arrayContaining([
        expect.objectContaining({ id: upload.body.evidence.id, signedUrl: expect.stringMatching(/^local-storage:\/\//) }),
        expect.objectContaining({ id: withoutLocation.body.evidence.id, latitude: null }),
      ]),
    });
    expect(repHistory.body.executions[0].evidence[0]).not.toHaveProperty("objectKey");
    expect(repHistory.body.executions[0].evidence[0]).not.toHaveProperty("checksum");

    const adminHistory = await request(app)
      .get(`/admin/field/retailers/${ids.retailerA}/marketing-history`)
      .set("Authorization", `Bearer ${managerToken}`)
      .expect(200);
    expect(adminHistory.body.executions).toHaveLength(1);
    expect(adminHistory.body.executions[0].evidence).toHaveLength(2);

    await request(app)
      .get(`/rep/field/retailers/${ids.retailerA}/marketing-history`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(404);

    await request(app)
      .post(`/rep/field/tasks/${task.id}/evidence`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ contentType: "image/jpeg", bodyBase64: Buffer.from("other rep").toString("base64") })
      .expect(404);
    await request(app)
      .get(`/rep/field/tasks/${task.id}/evidence`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(404);
  });
});

describe("a planned stop and the visit that happened stay one record", () => {
  it("does not link a check-in to an unpublished route stop", async () => {
    const plan = await prisma.routePlan.create({
      data: {
        salespersonId: ids.staffB,
        planDate: dateColumn(new Date()),
        status: "draft",
        stops: { create: [{ retailerId: ids.retailerB, sequence: 1, purpose: "service" }] },
      },
      include: { stops: true },
    });
    const checkIn = await request(app)
      .post(`/rep/retailers/${ids.retailerB}/check-in`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send(coordinates)
      .expect(201);
    expect(checkIn.body.visit.routeStopId).toBeNull();
    expect(await prisma.routePlanStop.findUniqueOrThrow({ where: { id: plan.stops[0].id } }))
      .toMatchObject({ status: "pending" });
    await prisma.salesVisit.delete({ where: { id: checkIn.body.visit.id } });
    await prisma.routePlanStop.delete({ where: { id: plan.stops[0].id } });
    await prisma.routePlan.delete({ where: { id: plan.id } });
  });

  it("links the route stop on check-in and settles it only on checkout", async () => {
    const planDate = dateColumn(new Date());
    const plan = await prisma.routePlan.create({
      data: {
        salespersonId: ids.staffA,
        planDate,
        status: "published",
        publishedAt: new Date(),
        stops: { create: [{ retailerId: ids.retailerA, sequence: 1, purpose: "collection" }] },
      },
      include: { stops: true },
    });

    const before = await request(app)
      .get("/rep/field/route")
      .set("Authorization", `Bearer ${tokenA}`);
    expect(before.body.route.progress).toMatchObject({ total: 1, pending: 1, completionPct: 0 });
    expect(before.body.route.nextStop.id).toBe(plan.stops[0].id);

    const checkIn = await request(app)
      .post(`/rep/retailers/${ids.retailerA}/check-in`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send(coordinates);
    expect(checkIn.status).toBe(201);
    expect(checkIn.body.visit.routeStopId).toBe(plan.stops[0].id);
    // The visit inherits the purpose the stop was planned for.
    expect(checkIn.body.visit.purpose).toBe("collection");

    const scheduledFollowUpAt = new Date(Date.now() + 5 * 86_400_000);
    const followUp = await request(app)
      .post("/rep/field/activities")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        retailerId: ids.retailerA,
        visitId: checkIn.body.visit.id,
        type: "follow_up_required",
        notes: "Recheck the display next week",
        followUpAt: scheduledFollowUpAt.toISOString(),
        clientReference: `visit-follow-up-${run}`,
      });
    expect(followUp.status).toBe(201);
    const savedFollowUp = await prisma.customerActivity.findUniqueOrThrow({
      where: {
        salespersonId_clientReference: {
          salespersonId: ids.staffA,
          clientReference: `visit-follow-up-${run}`,
        },
      },
    });
    expect(savedFollowUp).toMatchObject({
      retailerId: ids.retailerA,
      salespersonId: ids.staffA,
      visitId: checkIn.body.visit.id,
      type: "follow_up_required",
      followUpAt: scheduledFollowUpAt,
    });
    const activityFeed = await request(app)
      .get(`/rep/field/activity-feed?from=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .expect(200);
    expect(activityFeed.body.entries).toContainEqual(
      expect.objectContaining({
        id: `activity-${followUp.body.activity.id}`,
        kind: "activity",
        title: "follow_up_required",
        retailer: { id: ids.retailerA, name: "Field Store A" },
        followUpAt: scheduledFollowUpAt.toISOString(),
      })
    );

    const retry = await request(app)
      .post(`/rep/retailers/${ids.retailerA}/check-in`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send(coordinates);
    expect(retry.status).toBe(201);
    expect(retry.body.visit.id).toBe(checkIn.body.visit.id);
    expect(await prisma.salesVisit.count({ where: { salespersonId: ids.staffA, checkedOutAt: null } })).toBe(1);

    const recovered = await request(app)
      .get("/rep/visits")
      .set("Authorization", `Bearer ${tokenA}`);
    expect(recovered.body.visits).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: checkIn.body.visit.id,
        retailerId: ids.retailerA,
        checkedOutAt: null,
      }),
    ]));

    const order = await request(app)
      .post("/rep/orders")
      .set("Authorization", `Bearer ${tokenA}`)
      .set("Idempotency-Key", `visit-order-${run}`)
      .send({ retailerId: ids.retailerA, items: [{ variantId: ids.variant, qty: 1 }] });
    expect(order.status).toBe(201);
    const orderReadback = await request(app)
      .get(`/rep/orders/${order.body.order.id}`)
      .set("Authorization", `Bearer ${tokenA}`);
    expect(orderReadback.status).toBe(200);
    expect(orderReadback.body.order.id).toBe(order.body.order.id);
    expect(orderReadback.body.order).toMatchObject({
      source: "SALESPERSON_APP",
      creatorName: "Field Staff A",
      retailer: { id: ids.retailerA, name: "Field Store A" },
      createdAt: expect.any(String),
    });
    const commercialCodes = orderReadback.body.commercialStatus.timeline.map((event: { code: string }) => event.code);
    expect(commercialCodes).toContain("SALES_ORDER_PUNCHED");
    if (order.body.dispatchAuthorization) {
      expect(commercialCodes.filter((code: string) => code === "SALES_ORDER_CREATED")).toHaveLength(1);
      expect(orderReadback.body.commercialStatus.currentCode).toBe("SALES_ORDER_CREATED");
    } else {
      expect(commercialCodes).toContain("SALES_ORDER_APPROVAL_SENT");
      expect(commercialCodes).not.toContain("SALES_ORDER_CREATED");
      expect(orderReadback.body.commercialStatus.currentCode).toBe("SALES_ORDER_APPROVAL_SENT");
    }

    const visitAfterOrder = await prisma.salesVisit.findUniqueOrThrow({ where: { id: checkIn.body.visit.id } });
    expect(visitAfterOrder.checkedOutAt).toBeNull();
    const recoveredAfterOrder = await request(app)
      .get("/rep/visits")
      .set("Authorization", `Bearer ${tokenA}`);
    expect(recoveredAfterOrder.body.visits).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: checkIn.body.visit.id, checkedOutAt: null }),
    ]));

    const after = await request(app).get("/rep/field/route").set("Authorization", `Bearer ${tokenA}`);
    expect(after.body.route.progress).toMatchObject({ visited: 0, pending: 1, completionPct: 0 });
    expect(after.body.route.nextStop.id).toBe(plan.stops[0].id);
    expect(await prisma.salesVisit.count({ where: { retailerId: ids.retailerA } })).toBe(1);

    const checkOut = await request(app)
      .post(`/rep/visits/${checkIn.body.visit.id}/check-out`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        ...coordinates,
        outcome: "payment_collected",
        outcomes: ["payment_collected", "task_completed"],
        followUpAt: scheduledFollowUpAt.toISOString(),
        notes: "Collected part payment",
      });
    expect(checkOut.status).toBe(200);
    expect(checkOut.body.visit.outcome).toBe("payment_collected");
    expect(checkOut.body.visit.outcomes).toEqual(["payment_collected", "task_completed"]);
    expect(checkOut.body.visit.followUpAt).toBe(scheduledFollowUpAt.toISOString());
    const savedVisit = await prisma.salesVisit.findUniqueOrThrow({ where: { id: checkIn.body.visit.id } });
    expect(savedVisit).toMatchObject({
      outcome: "payment_collected",
      outcomes: ["payment_collected", "task_completed"],
      followUpAt: scheduledFollowUpAt,
    });
    const closedReadback = await request(app)
      .get("/rep/visits")
      .set("Authorization", `Bearer ${tokenA}`);
    expect(closedReadback.body.visits).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: checkIn.body.visit.id,
        checkedOutAt: expect.any(String),
      }),
    ]));
    const completed = await request(app).get("/rep/field/route").set("Authorization", `Bearer ${tokenA}`);
    expect(completed.body.route.progress).toMatchObject({ visited: 1, pending: 0, completionPct: 100 });
    expect(completed.body.route.nextStop).toBeNull();
  });

  it("refuses to skip a stop that belongs to another salesperson", async () => {
    const stop = await prisma.routePlanStop.findFirstOrThrow({
      where: { routePlan: { salespersonId: ids.staffA } },
    });
    const response = await request(app)
      .post(`/rep/field/route/stops/${stop.id}/skip`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ reason: "Not my beat" });
    expect(response.status).toBe(404);
  });
});

describe("today reads real work, not placeholders", () => {
  it("reports the day's own visits, activities and receivables", async () => {
    const response = await request(app)
      .get("/rep/field/today")
      .set("Authorization", `Bearer ${tokenA}`);

    expect(response.status).toBe(200);
    expect(response.body.todayMetrics.visits).toBe(1);
    expect(response.body.todayMetrics.productiveVisits).toBe(1);
    expect(response.body.todayMetrics.customersCovered).toBe(1);
    expect(response.body.route.progress.completionPct).toBe(100);
    expect(response.body.attendance.mark).toBe("present");
    // No target row exists for this salesperson, so no target is reported.
    expect(response.body.targets).toEqual([]);
    expect(response.body.pendingCollections.retailers).toEqual([]);
  });

  it("reports target versus achievement once a target exists", async () => {
    const now = new Date();
    await prisma.salesTarget.create({
      data: {
        salespersonId: ids.staffA,
        scope: "PERSONAL",
        metric: "visits",
        periodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
        periodEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)),
        targetValue: 4,
      },
    });

    const response = await request(app)
      .get("/rep/field/today")
      .set("Authorization", `Bearer ${tokenA}`);
    expect(response.body.targets).toHaveLength(1);
    expect(response.body.targets[0]).toMatchObject({
      metric: "visits",
      target: 4,
      actual: 1,
      remaining: 3,
      completionPct: 25,
      // The salesperson reads a sentence, not a pair of numbers.
      sentence: "3 more visits",
      source: "Store check-ins you recorded this period.",
    });
    // Today leads with a single target rather than a list.
    expect(response.body.headlineTarget).toMatchObject({ metric: "visits", remaining: 3 });
  });

  it("projects the activity timeline from canonical rows", async () => {
    const response = await request(app)
      .get("/rep/field/activity-feed")
      .set("Authorization", `Bearer ${tokenA}`);
    const kinds = response.body.entries.map((entry: any) => entry.kind);
    expect(kinds).toContain("workday_started");
    expect(kinds).toContain("workday_ended");
    expect(kinds).toContain("visit");
    expect(kinds).toContain("activity");
    expect(kinds).toContain("service_issue");
  });
});

describe("a salesperson without a planned beat can still sell", () => {
  it("limits the fast retailer summary and visits to the assigned salesperson", async () => {
    const summary = await request(app)
      .get(`/rep/retailers/${ids.retailerB}/summary`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(200);
    expect(summary.body).toMatchObject({
      retailer: { id: ids.retailerB, name: "Field Store B" },
      credit: { outstanding: expect.any(Number), available: expect.any(Number) },
      recentOrders: [], recentLedger: [],
    });
    expect(summary.body.retailer).not.toHaveProperty("salesRepId");
    expect(summary.body.financialSummary).not.toHaveProperty("reviewBalance");
    await request(app).get(`/rep/retailers/${ids.retailerB}/summary`).set("Authorization", `Bearer ${tokenA}`).expect(404);
    await request(app).get(`/rep/retailers/${ids.retailerB}/visits`).set("Authorization", `Bearer ${tokenA}`).expect(404);
    const visits = await request(app).get(`/rep/retailers/${ids.retailerB}/visits`).set("Authorization", `Bearer ${tokenB}`).expect(200);
    expect(visits.body.visits).toEqual(expect.any(Array));
  });

  it("lists an assigned retailer, loads its catalogue, and places an order with no route", async () => {
    const routeBefore = await request(app)
      .get("/rep/field/route")
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(200);
    expect(routeBefore.body.route).toBeNull();
    expect(
      await prisma.routePlan.count({
        where: { salespersonId: ids.staffB, planDate: dateColumn(new Date()) },
      })
    ).toBe(0);

    const retailerList = await request(app)
      .get("/rep/retailers")
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(200);
    expect(retailerList.body.retailers).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: ids.retailerB, name: "Field Store B" })])
    );

    const catalog = await request(app)
      .get(`/rep/retailers/${ids.retailerB}/catalog`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(200);
    expect(catalog.body.catalog).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: ids.product,
          variants: expect.arrayContaining([expect.objectContaining({ id: ids.variant })]),
        }),
      ])
    );

    const order = await request(app)
      .post("/rep/orders")
      .set("Authorization", `Bearer ${tokenB}`)
      .set("Idempotency-Key", `no-beat-order-${run}`)
      .send({ retailerId: ids.retailerB, items: [{ variantId: ids.variant, qty: 1 }] })
      .expect(201);
    const orderReadback = await request(app)
      .get(`/rep/orders/${order.body.order.id}`)
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(200);
    expect(orderReadback.body.order).toMatchObject({
      id: order.body.order.id,
      retailer: { id: ids.retailerB, name: "Field Store B" },
      source: "SALESPERSON_APP",
    });

    const routeAfter = await request(app)
      .get("/rep/field/route")
      .set("Authorization", `Bearer ${tokenB}`)
      .expect(200);
    expect(routeAfter.body.route).toBeNull();
    expect(
      await prisma.routePlan.count({
        where: { salespersonId: ids.staffB, planDate: dateColumn(new Date()) },
      })
    ).toBe(0);
  });
});

describe("daily team sales summary uses canonical orders", () => {
  it("reconciles date-bounded order totals across multiple assigned salespeople", async () => {
    const from = "2026-09-20T00:00:00.000Z";
    const to = "2026-09-20T23:59:59.999Z";
    await prisma.order.createMany({
      data: [
        {
          retailerId: ids.retailerA,
          placedBy: "rep",
          placedByRepId: ids.repA,
          orderTotal: "1250.50",
          createdAt: new Date("2026-09-20T09:00:00.000Z"),
        },
        {
          retailerId: ids.retailerB,
          placedBy: "rep",
          placedByRepId: ids.repB,
          orderTotal: "2750.25",
          createdAt: new Date("2026-09-20T11:00:00.000Z"),
        },
        {
          retailerId: ids.retailerB,
          placedBy: "rep",
          placedByRepId: ids.repB,
          orderTotal: "1499.75",
          createdAt: new Date("2026-09-20T23:59:59.999Z"),
        },
        {
          retailerId: ids.retailerA,
          placedBy: "rep",
          placedByRepId: ids.repA,
          orderTotal: "9000.00",
          createdAt: new Date("2026-09-21T00:00:00.000Z"),
        },
      ],
    });

    const response = await request(app)
      .get("/admin/field/team")
      .query({ from, to })
      .set("Authorization", `Bearer ${managerToken}`)
      .expect(200);

    const metricsByStaff = new Map(
      response.body.members.map((member: any) => [member.salespersonId, member.metrics])
    );
    expect([...metricsByStaff.keys()].sort()).toEqual([ids.staffA, ids.staffB].sort());
    expect(metricsByStaff.get(ids.staffA)).toMatchObject({ orders: 1, orderValue: 1250.5 });
    expect(metricsByStaff.get(ids.staffB)).toMatchObject({ orders: 2, orderValue: 4250 });
    expect(
      [...metricsByStaff.values()].reduce((sum: number, metrics: any) => sum + metrics.orderValue, 0)
    ).toBe(5500.5);

    const adminDateOnly = await request(app)
      .get("/admin/field/team")
      .query({ to: "2026-09-20" })
      .set("Authorization", `Bearer ${managerToken}`)
      .expect(200);
    const dateOnlyMetrics = new Map(
      adminDateOnly.body.members.map((member: any) => [member.salespersonId, member.metrics])
    );
    expect([...dateOnlyMetrics.keys()].sort()).toEqual([ids.staffA, ids.staffB].sort());
    expect(dateOnlyMetrics.get(ids.staffA)).toMatchObject({ orders: 1, orderValue: 1250.5 });
    expect(dateOnlyMetrics.get(ids.staffB)).toMatchObject({ orders: 2, orderValue: 4250 });
  });
});

describe("leave is decided by someone else", () => {
  it("lets the reporting manager approve or reject and read back leave decisions", async () => {
    const created = await request(app)
      .post("/rep/field/leave")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        fromDate: new Date(Date.now() + 5 * 86_400_000).toISOString(),
        toDate: new Date(Date.now() + 6 * 86_400_000).toISOString(),
        type: "casual",
        reason: "Family function",
      });
    expect(created.status).toBe(201);

    const overlapping = await request(app)
      .post("/rep/field/leave")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        fromDate: new Date(Date.now() + 5 * 86_400_000).toISOString(),
        toDate: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        type: "casual",
        reason: "Same days again",
      });
    expect(overlapping.status).toBe(409);

    // A salesperson session cannot reach the deciding route at all.
    const decide = await request(app)
      .post(`/admin/field/leave/${created.body.request.id}/decision`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ decision: "approved" });
    expect([401, 403]).toContain(decide.status);

    const stillPending = await prisma.leaveRequest.findUniqueOrThrow({
      where: { id: created.body.request.id },
    });
    expect(stillPending.status).toBe("pending");

    const pendingQueue = await request(app)
      .get("/admin/field/leave")
      .query({ status: "pending", salespersonId: ids.staffA })
      .set("Authorization", `Bearer ${managerToken}`)
      .expect(200);
    expect(pendingQueue.body.requests).toContainEqual(
      expect.objectContaining({
        id: created.body.request.id,
        salespersonId: ids.staffA,
        status: "pending",
      })
    );

    const approved = await request(app)
      .post(`/admin/field/leave/${created.body.request.id}/decision`)
      .set("Authorization", `Bearer ${managerToken}`)
      .send({ decision: "approved", note: "Coverage assigned" })
      .expect(200);
    expect(approved.body.request).toMatchObject({
      id: created.body.request.id,
      status: "approved",
      decidedByStaffId: ids.manager,
      decisionNote: "Coverage assigned",
      decidedAt: expect.any(String),
    });
    const savedApproval = await prisma.leaveRequest.findUniqueOrThrow({
      where: { id: created.body.request.id },
    });
    expect(savedApproval).toMatchObject({
      status: "approved",
      decidedByStaffId: ids.manager,
      decisionNote: "Coverage assigned",
      decidedAt: expect.any(Date),
    });

    const secondRequest = await request(app)
      .post("/rep/field/leave")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        fromDate: new Date(Date.now() + 8 * 86_400_000).toISOString(),
        toDate: new Date(Date.now() + 9 * 86_400_000).toISOString(),
        type: "casual",
        reason: "Personal appointment",
      })
      .expect(201);
    const rejected = await request(app)
      .post(`/admin/field/leave/${secondRequest.body.request.id}/decision`)
      .set("Authorization", `Bearer ${managerToken}`)
      .send({ decision: "rejected", note: "Peak-period coverage required" })
      .expect(200);
    expect(rejected.body.request).toMatchObject({
      id: secondRequest.body.request.id,
      status: "rejected",
      decidedByStaffId: ids.manager,
      decisionNote: "Peak-period coverage required",
      decidedAt: expect.any(String),
    });
    const savedRejection = await prisma.leaveRequest.findUniqueOrThrow({
      where: { id: secondRequest.body.request.id },
    });
    expect(savedRejection).toMatchObject({
      status: "rejected",
      decidedByStaffId: ids.manager,
      decisionNote: "Peak-period coverage required",
      decidedAt: expect.any(Date),
    });

    const decisionHistory = await request(app)
      .get("/admin/field/leave")
      .query({ salespersonId: ids.staffA })
      .set("Authorization", `Bearer ${managerToken}`)
      .expect(200);
    expect(decisionHistory.body.requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: created.body.request.id, status: "approved" }),
        expect.objectContaining({ id: secondRequest.body.request.id, status: "rejected" }),
      ])
    );
  });
});
