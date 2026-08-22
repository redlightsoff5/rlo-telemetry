# Deuda técnica conocida

Cosas que funcionan lo bastante bien para estar en producción y que sabemos que
no están terminadas. Cada entrada dice qué se observa, por qué no se arregló
todavía, y qué haría falta para cerrarla.

Una entrada aquí no es una excusa: es un compromiso de que el problema está
medido y localizado, no descubierto por un usuario.

---

## TD-01 · El detector de frenadas encuentra menos curvas de las que existen

**Observado.** En vuelta de carrera de Hungría 2026, la detección encuentra
**7 tramos de frenada para LEC y 6 para NOR de ~14 curvas** del circuito. En
Zandvoort FP1 la cobertura es mejor (10–11 de 14) pero tampoco completa. El
resultado es que *Braking overview* pinta bastantes `—`.

**Medido el 2026-08-22** con `peak_sustained_deceleration` ya en vigor. El
cambio a deceleración sostenida costó exactamente **1** valor de los 13
detectados; el resto de los huecos son anteriores y vienen del detector.

**Dónde.** `backend/app.py`, endpoint `/api/braking`. El algoritmo camina hacia
atrás desde el vértice buscando el primer toque de freno, y corta cuando
encuentra un hueco real de acelerador (>25 m sin frenar, o acelerador ≥ 80 %).
En vuelta de carrera un piloto llega a muchas curvas levantando en vez de
frenando, así que no hay ningún tramo que encontrar.

**El problema de fondo.** Ahora mismo el gráfico no distingue dos cosas
distintas:

* **no braking event** — el piloto no frenó ahí. Es un dato, y es interesante:
  significa que llegó levantando.
* **detection failure** — el piloto frenó y el algoritmo no lo encontró.

Las dos salen como `—`, que es honesto pero pobre: se está tirando información
real al mismo cubo que un fallo.

**Para cerrarla.** Separar los dos casos y etiquetarlos distinto en la tabla y
en el gráfico. Probablemente requiere:

1. comprobar si hubo *cualquier* muestra de freno en la ventana de la curva
   antes de decidir que no hay evento;
2. si la hubo pero el walk-back no la ató al vértice, marcarlo como fallo de
   detección y no como ausencia;
3. relajar el corte de 25 m / 80 % en vueltas de carrera, donde el patrón de
   aproximación es distinto al de una vuelta lanzada.

**No tocado a propósito** en la iteración del 2026-08-22: el encargo era
corregir la presentación, no el detector, y cambiar el algoritmo sin un plan de
validación propio habría movido números en toda la sección de frenadas.

---

## TD-02 · Una sesión sin datos publicados muestra la excepción cruda

**Observado.** Al abrir una sesión que acaba de terminar y cuyos datos F1
todavía no ha publicado, la aplicación devuelve HTTP 502 con el texto
`No se pudieron procesar las vueltas: The data you are trying to access has not
been loaded yet.` en lugar del mensaje que ya existe para ese caso
(`laps_unavailable_error`, que explica que F1 publica la telemetría un rato
después).

**Dónde.** `backend/api_v2.py::_prepare`. El `except
fastf1.exceptions.DataNotLoadedError` envuelve `load_session`, pero la excepción
la lanza `lap_frame(session)` una línea más abajo, que cae en el `except
Exception` genérico.

**Impacto.** Cosmético pero visible justo cuando más gente mira: en la hora
siguiente a una clasificación o una carrera.

**Para cerrarla.** Envolver también `lap_frame` en el mismo `except`. Es un
cambio de una línea; está sin hacer porque las iteraciones en las que apareció
tenían el alcance cerrado a otra cosa.
