from pricing import calc_total


def checkout(cart):
    return {"total": calc_total(cart)}
