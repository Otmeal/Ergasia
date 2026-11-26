export type Tag = {
  id: string
  name: string
  color: string
  createdAt: string
  updatedAt: string
  _count?: {
    workBlocks: number
  }
}

export type WorkBlock = {
  id: string
  title: string
  notes: string | null
  startedAt: string
  endedAt: string
  groupId: string | null
  segments: TimeSegment[]
  tags: Tag[]
  createdAt: string
  updatedAt: string
}

export type TimeSegment = { startedAt: string; endedAt: string }

export type WorkBlockGroup = {
  id: string
  title: string
  notes: string | null
  tags: Tag[]
  createdAt: string
  updatedAt: string
}

export type WorkBlockGroupPayload = {
  id?: string
  title: string
  notes?: string
  tagIds?: string[]
}

export type WorkBlockPayload = {
  id?: string
  title: string
  notes?: string
  startedAt: string
  endedAt: string
  tagIds?: string[]
  groupId?: string | null
  segments?: TimeSegment[]
}

export type TagPayload = {
  id?: string
  name: string
  color: string
}

export type WorkBlockChange = {
  entity: 'workBlock' | 'workBlockGroup'
  action: SyncAction
  recordId: string
  payload?: SyncPayload
}

export type SyncEntity = 'tag' | 'workBlock' | 'workBlockBatch'

export type SyncAction = 'create' | 'update' | 'delete'

export type SyncPayload = Record<string, unknown>

export type SyncOperation = {
  operationId: string
  entity: SyncEntity
  action: SyncAction
  recordId: string
  payload?: SyncPayload
  queuedAt: string
  sequence?: number
}

export type SyncOperationResult = {
  operationId: string
  entity: SyncEntity
  action: SyncAction
  recordId: string
  status: 'applied' | 'failed'
  message?: string
}

export type SyncResponse = {
  results: SyncOperationResult[]
  workBlocks: WorkBlock[]
  workBlockGroups: WorkBlockGroup[]
  tags: Tag[]
  serverTime: string
}
