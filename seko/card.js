// Only the current official card may operate on the IDs returned by its preparation call.
function cardHandler(data, call) {
  const batch = data.batch
  const ids = batch?.operation_ids ?? (data.operation ? [data.operation.id] : [])
  const cancelled = new Set()
  const owns = id => typeof id === 'string' && ids.includes(id)
  const matches = (actual, expected) => typeof expected === 'string' && actual === expected
  return async (name, args) => {
    let allowed = false
    switch (name) {
      case 'list_models':
      case 'get_model':
        allowed = ids.length > 0
        break
      case 'get_generation':
      case 'update_generation':
      case 'confirm_generation':
      case 'cancel_generation':
        allowed = owns(args.operation_id)
        break
      case 'get_image_batch':
      case 'get_video_batch':
      case 'confirm_image_batch':
      case 'confirm_video_batch': {
        const requested = name.startsWith('get_') ? args.operation_ids : args.operations?.map(o => o.operation_id)
        allowed = Array.isArray(requested) && requested.length > 0 && requested.every(owns) &&
          new Set(requested).size === requested.length && name.endsWith('_' + batch?.media_type + '_batch')
        break
      }
      case 'update_story_import':
      case 'confirm_story_import':
      case 'cancel_story_import':
        allowed = matches(args.import_id, data.story_import?.id)
        break
      case 'update_asset_batch':
      case 'confirm_asset_batch':
      case 'cancel_asset_batch':
        allowed = matches(args.batch_id, batch?.id) && !ids.length
        break
    }
    if (!allowed) throw new Error('该操作不属于当前 Seko 卡片')
    const result = await call(name, args)
    const output = result.structuredContent
    const state = output?.operation ?? output?.story_import ?? output?.batch
    let done = false
    if (!result.isError && state && !output.read_error) {
      if (name === 'cancel_generation' && state.status === 'cancelled') cancelled.add(args.operation_id)
      if (name.startsWith('confirm_') || name.startsWith('cancel_') || name === 'get_generation') {
        done = ['submitted', 'cancelled', 'canceled'].includes(state.status)
        if (ids.length > 1 && output.operation) done = cancelled.size === ids.length
      }
      if (output.batch?.items?.length && ids.length) {
        done = output.batch.items.every(item => ['submitted', 'cancelled', 'canceled'].includes(item.operation?.status))
      }
    }
    return { result, done }
  }
}

module.exports = { cardHandler }
