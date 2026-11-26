ALTER TABLE "WorkBlock" ADD COLUMN "groupId" TEXT, ADD COLUMN "segments" JSONB;
CREATE TABLE "WorkBlockGroup" (
  "id" TEXT NOT NULL, "title" TEXT NOT NULL, "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "WorkBlockGroup_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "SyncReceipt" (
  "operationId" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SyncReceipt_pkey" PRIMARY KEY ("operationId")
);
CREATE TABLE "_TagToWorkBlockGroup" (
  "A" TEXT NOT NULL, "B" TEXT NOT NULL,
  CONSTRAINT "_TagToWorkBlockGroup_AB_pkey" PRIMARY KEY ("A", "B")
);
CREATE INDEX "WorkBlock_groupId_idx" ON "WorkBlock"("groupId");
CREATE INDEX "_TagToWorkBlockGroup_B_index" ON "_TagToWorkBlockGroup"("B");
ALTER TABLE "WorkBlock" ADD CONSTRAINT "WorkBlock_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "WorkBlockGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "_TagToWorkBlockGroup" ADD CONSTRAINT "_TagToWorkBlockGroup_A_fkey" FOREIGN KEY ("A") REFERENCES "Tag"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "_TagToWorkBlockGroup" ADD CONSTRAINT "_TagToWorkBlockGroup_B_fkey" FOREIGN KEY ("B") REFERENCES "WorkBlockGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;
